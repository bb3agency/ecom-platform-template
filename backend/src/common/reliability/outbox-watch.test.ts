import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HealthService } from '@modules/health/health.service';
import type { AlertDeliveryResult } from '@modules/notifications/notification-failure-alert';
import { createFakeMaintenanceState } from './maintenance-state.fake';
import {
  buildRestartShedReason,
  buildRestoredState,
  resetMaintenanceStateForTests,
  type MaintenanceStateRecord
} from './maintenance-state';
import { createOutboxWatch, currentOutboxBacklog, resetOutboxWatchForTests } from './outbox-watch';

const MINUTE = 60 * 1000;
const START = Date.parse('2026-12-23T10:00:00Z');

type Row = { updatedAt: Date; lockedUntil: Date | null };

describe('outbox watch', () => {
  let rows: Row[];
  let paused: boolean;
  let store: ReturnType<typeof createFakeMaintenanceState>;
  let onRead: () => void;
  const alert = vi.fn(async (_message: string): Promise<AlertDeliveryResult> => 'sent');
  const redisKeys = new Map<string, number>();

  const watch = () => {
    const free = () => rows.filter((row) => !row.lockedUntil || row.lockedUntil.getTime() < Date.now());
    return createOutboxWatch({
      prisma: {
        ...store.prisma,
        outboxMessage: {
          findFirst: async () => {
            onRead();
            return free().sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())[0] ?? null;
          },
          count: async () => free().length
        }
      } as never,
      redis: {
        get: async () => null,
        set: async (key: string, _value: string, _ex: string, seconds: number, nx?: string) => {
          if (nx !== 'NX') return 'OK';
          if ((redisKeys.get(key) ?? 0) > Date.now()) return null;
          redisKeys.set(key, Date.now() + seconds * 1000);
          return 'OK';
        },
        del: async (key: string) => redisKeys.delete(key)
      },
      outboxQueue: { isPaused: async () => paused },
      alert
    });
  };

  /** Runs the check every 30 seconds, as the API does. */
  const pass = async (check: () => Promise<void>, minutes: number): Promise<void> => {
    for (let i = 0; i < minutes * 2; i += 1) {
      vi.setSystemTime(Date.now() + 30_000);
      await check();
    }
  };
  const row = (minutesOld = 0): Row => ({ updatedAt: new Date(Date.now() - minutesOld * MINUTE), lockedUntil: null });
  const setMode = (change: Partial<MaintenanceStateRecord>): void =>
    store.replace({ ...buildRestoredState('normal', Date.now()), ...change });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START);
    resetMaintenanceStateForTests();
    resetOutboxWatchForTests();
    store = createFakeMaintenanceState();
    rows = [];
    paused = false;
    onRead = () => undefined;
    redisKeys.clear();
    alert.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('alerts once when nothing is taken for 5 minutes, and again an hour later while it lasts', async () => {
    const check = watch();
    rows = [row()];
    await pass(check, 5);
    expect(alert).not.toHaveBeenCalled();
    await pass(check, 1);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0]?.[0]).toContain('workers');
    await pass(check, 50);
    expect(alert).toHaveBeenCalledTimes(1);
    await pass(check, 20);
    expect(alert).toHaveBeenCalledTimes(2);
  });

  it('alerts again at the next check when the mail could not be sent, and then once an hour', async () => {
    const check = watch();
    rows = [row()];
    alert.mockResolvedValueOnce('failed');
    await pass(check, 6);
    expect(alert).toHaveBeenCalledTimes(2);
    await pass(check, 50);
    expect(alert).toHaveBeenCalledTimes(2);
  });

  it('says in the readiness answer that the workers are not responding, although every queue is empty', async () => {
    const check = watch();
    const health = new HealthService({
      prisma: { $queryRaw: async () => [] },
      redis: { ping: async () => 'PONG' },
      hasDecorator: () => true,
      queues: {
        notifications: { getJobCounts: async () => ({ waiting: 0, active: 0 }), getWaiting: async () => [] }
      }
    } as never);
    rows = [row(), row()];
    await pass(check, 4);
    expect((await health.checkReadiness()).queues.workerFreshness).toBe('fresh');
    await pass(check, 2);
    const answer = await health.checkReadiness();
    expect(answer.degradationMode).toBe('queue_stale');
    expect(answer.queues).toMatchObject({ workerFreshness: 'stale', waiting: 2, oldestWaitingAgeSeconds: 360 });

    rows = [];
    await pass(check, 1);
    expect((await health.checkReadiness()).queues).toMatchObject({ workerFreshness: 'fresh', waiting: 0 });
  });

  describe('stays quiet', () => {
    it('in a store without orders, and while the workers take every row', async () => {
      const check = watch();
      await pass(check, 60);
      for (let i = 0; i < 30; i += 1) {
        rows = [row()];
        await pass(check, 1);
      }
      expect(alert).not.toHaveBeenCalled();
    });

    it('right after a start, about rows that were written long before it', async () => {
      rows = [row(180)];
      const check = watch();
      await pass(check, 4);
      expect(alert).not.toHaveBeenCalled();
      expect(currentOutboxBacklog()?.since).toBe(START);
    });

    it('about a row a worker holds, or whose hold has only just run out', async () => {
      const check = watch();
      rows = [{ ...row(), lockedUntil: new Date(Date.now() + 5 * MINUTE) }];
      await pass(check, 9);
      expect(alert).not.toHaveBeenCalled();
    });

    it('during maintenance and a scheduled restart, and until 5 minutes after them', async () => {
      const check = watch();
      rows = [row()];
      setMode({ mode: 'maintenance', phase: 'active' });
      await pass(check, 120);
      setMode({
        mode: 'emergency',
        reason: buildRestartShedReason('job-1', 'normal'),
        pendingUntil: new Date(Date.now() + 60 * MINUTE).toISOString()
      });
      await pass(check, 10);
      setMode({});
      await pass(check, 4);
      expect(alert).not.toHaveBeenCalled();
      await pass(check, 2);
      expect(alert).toHaveBeenCalledTimes(1);
    });

    it('while the queue is paused, unless it stays so for half an hour', async () => {
      const check = watch();
      rows = [row()];
      paused = true;
      await pass(check, 30);
      expect(alert).not.toHaveBeenCalled();
      await pass(check, 7);
      expect(alert).toHaveBeenCalledTimes(1);
      expect(alert.mock.calls[0]?.[0]).toContain('paused');
    });

    it('when the check itself had to wait, as behind a long migration, or could not read', async () => {
      const check = watch();
      rows = [row()];
      await pass(check, 1);
      onRead = () => vi.setSystemTime(Date.now() + 20 * MINUTE);
      await check();
      onRead = () => undefined;
      await pass(check, 4);
      onRead = () => {
        throw new Error('Timed out fetching a new connection from the connection pool');
      };
      await pass(check, 1);
      onRead = () => undefined;
      await pass(check, 4);
      expect(alert).not.toHaveBeenCalled();
    });
  });
});
