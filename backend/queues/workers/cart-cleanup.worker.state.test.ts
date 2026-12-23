import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as alertModule from '@modules/notifications/notification-failure-alert';
import { createFakeMaintenanceState } from '@common/reliability/maintenance-state.fake';
import {
  parseRestartShed,
  readMaintenanceState,
  resetMaintenanceStateForTests,
  type MaintenanceStateRecord
} from '@common/reliability/maintenance-state';
import { createCartCleanupWorker, type CartCleanupWorkerDeps } from './cart-cleanup.worker';

type Job = { name: string; id: string; data: Record<string, unknown>; updateData: (data: Record<string, unknown>) => Promise<void> };

const NORMAL: MaintenanceStateRecord = {
  mode: 'normal',
  phase: null,
  pendingUntil: null,
  activatedAt: null,
  reason: null,
  setByOpsUserId: 'ops-1',
  setAt: '2026-12-22T09:00:00.000Z',
  updatedAt: '2026-12-22T09:00:00.000Z'
};
const PENDING: MaintenanceStateRecord = {
  ...NORMAL,
  mode: 'maintenance',
  phase: 'pending',
  pendingUntil: '2099-01-01T00:02:00.000Z'
};
const QUEUES = [
  'orderProcessing', 'notifications', 'shipping', 'inventoryAlerts', 'refunds',
  'analytics', 'cartCleanup', 'outboxDispatch', 'reconciliation', 'deadLetter'
];

describe('cart-cleanup worker: maintenance and restart state', () => {
  let store: ReturnType<typeof createFakeMaintenanceState>;
  let run: (job: Job) => Promise<void>;
  let paused: Set<string>;
  let unresumable: Set<string>;
  const orderCount = vi.fn();
  const publish = vi.fn();
  const sleep = vi.fn();

  const job = (name: string, data: Record<string, unknown> = {}): Job => {
    const created: Job = {
      name,
      id: 'job-1',
      data,
      updateData: async (next) => {
        created.data = next;
      }
    };
    return created;
  };

  beforeEach(() => {
    vi.stubEnv('REDIS_URL', '');
    resetMaintenanceStateForTests();
    store = createFakeMaintenanceState(NORMAL);
    paused = new Set();
    unresumable = new Set();
    orderCount.mockReset().mockResolvedValue(0);
    publish.mockReset().mockResolvedValue(1);
    sleep.mockReset().mockResolvedValue(undefined);
    vi.spyOn(alertModule, 'sendProcessRestartAlert').mockResolvedValue(undefined);
    vi.spyOn(alertModule, 'sendTechnicalFailureAlert').mockResolvedValue('sent');
    vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    const registry = Object.fromEntries(
      QUEUES.map((key) => [
        key,
        {
          pause: async () => void paused.add(key),
          resume: async () => {
            if (unresumable.has(key)) throw new Error('Connection is closed.');
            paused.delete(key);
          },
          // The job under test is itself active on cart-cleanup, as in production.
          getActiveCount: async () => (key === 'cartCleanup' ? 1 : 0),
          close: async () => undefined
        }
      ])
    );
    const deps = {
      Worker: function (_name: string, processor: typeof run) {
        run = processor;
      },
      prisma: { ...store.prisma, order: { count: orderCount } },
      createPublisher: () => ({ publish, quit: async () => 'OK' }),
      createQueueRegistry: () => registry,
      sleep,
      paymentDrainTimeoutMs: 20,
      queueDrainTimeoutMs: 20,
      queuePauseGraceMs: 0,
      pauseAndDrainQueuesEnabled: true
    };
    createCartCleanupWorker({}, deps as unknown as CartCleanupWorkerDeps);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('pauses checkout only while the restart runs and goes back to the previous mode', async () => {
    store.replace({ ...NORMAL, mode: 'reduced' });
    const modes: string[] = [];
    orderCount.mockImplementation(async () => {
      modes.push(store.current()?.mode ?? 'none');
      return 0;
    });
    publish.mockImplementation(async () => {
      modes.push(store.current()?.mode ?? 'none');
      return 1;
    });

    await run(job('scheduled-process-restart'));

    expect(modes).toEqual(['emergency', 'reduced']);
  });

  it('leaves a shed that expires by itself when the worker dies mid-restart', async () => {
    // The job stops where the process died: in the middle of the drain.
    orderCount.mockReturnValue(new Promise(() => undefined));
    void run(job('scheduled-process-restart'));
    await vi.waitFor(() => expect(orderCount).toHaveBeenCalled());

    const row = store.current();
    expect(parseRestartShed({ mode: 'emergency', reason: row?.reason ?? null })?.restoreMode).toBe('normal');
    resetMaintenanceStateForTests();
    const later = await readMaintenanceState({
      prisma: store.prisma,
      redis: null,
      now: () => (row?.pendingUntil?.getTime() ?? 0) + 1
    });
    expect(later.mode).toBe('normal');
  });

  it('does not touch a mode the operator chose, before or during the restart', async () => {
    store.replace({ ...NORMAL, mode: 'emergency', reason: 'incident' });
    await run(job('scheduled-process-restart'));
    expect(store.current()).toMatchObject({ mode: 'emergency', reason: 'incident' });

    store.replace(NORMAL);
    orderCount.mockImplementation(async () => {
      store.replace({ ...PENDING, setAt: '2026-12-22T10:00:00.000Z' });
      return 0;
    });
    await run(job('scheduled-process-restart'));
    expect(store.current()?.mode).toBe('maintenance');
  });

  it('restarts once when BullMQ hands the stalled job to the restarted worker', async () => {
    const restart = job('scheduled-process-restart');
    await run(restart);
    await run(restart);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('does not wait for its own job while draining', async () => {
    await run(job('scheduled-process-restart'));
    store.replace(PENDING);
    await run(job('maintenance-activation', { pendingUntil: PENDING.pendingUntil }));
    expect(sleep).not.toHaveBeenCalled();
    expect(store.current()?.phase).toBe('active');
  });

  it('resumes the queues and restarts when the database fails during the drain', async () => {
    orderCount.mockResolvedValueOnce(3).mockRejectedValueOnce(new Error("Can't reach database server"));
    await run(job('scheduled-process-restart'));
    // Refunds wait for the restarted worker, which resumes them.
    expect([...paused]).toEqual(['refunds']);
    expect(orderCount).toHaveBeenCalledTimes(3);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(alertModule.sendTechnicalFailureAlert).not.toHaveBeenCalled();
  });

  it('goes on after the time limit when the database stays away', async () => {
    orderCount.mockRejectedValue(new Error("Can't reach database server"));
    await run(job('scheduled-process-restart'));
    expect([...paused]).toEqual(['refunds']);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(alertModule.sendTechnicalFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({ template: 'ProcessRestartPaymentDrainTimeout' })
    );
  });

  it('mails which queues the maintenance cutover could not resume', async () => {
    store.replace(PENDING);
    unresumable.add('shipping');
    await run(job('maintenance-activation', { pendingUntil: PENDING.pendingUntil }));
    expect([...paused]).toEqual(['shipping']);
    const alerts = vi.mocked(alertModule.sendTechnicalFailureAlert).mock.calls.map(([alert]) => alert);
    expect(alerts).toEqual([expect.objectContaining({ template: 'ProcessRestartQueueResumeFailed' })]);
    expect(alerts[0]?.errorMessage).toContain('failed on shipping after');
  });

  it('ignores the cutover job of an earlier maintenance window', async () => {
    store.replace(PENDING);
    await run(job('maintenance-activation', { pendingUntil: '2099-01-01T00:01:00.000Z' }));
    expect(store.current()?.phase).toBe('pending');
  });

  it('does not re-enter maintenance when the operator cancels during the drain', async () => {
    store.replace(PENDING);
    orderCount.mockImplementation(async () => {
      store.replace({ ...NORMAL, setAt: '2026-12-22T10:00:00.000Z' });
      return 0;
    });
    await run(job('maintenance-activation', { pendingUntil: PENDING.pendingUntil }));
    expect(store.current()?.mode).toBe('normal');
    expect([...paused]).toEqual([]);
  });

  it('resumes the queues when the cutover fails half-way', async () => {
    store.replace(PENDING);
    orderCount.mockRejectedValue(new Error('db gone'));
    await run(job('maintenance-activation', { pendingUntil: PENDING.pendingUntil }));
    expect([...paused]).toEqual([]);
  });
});
