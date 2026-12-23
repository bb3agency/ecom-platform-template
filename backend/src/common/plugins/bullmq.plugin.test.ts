import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

const state = vi.hoisted(() => ({
  upsertJobScheduler: vi.fn().mockResolvedValue(undefined),
  upsertCartCleanupScheduler: vi.fn().mockResolvedValue(undefined),
  upsertReconciliationScheduler: vi.fn().mockResolvedValue(undefined),
  removeReconciliationScheduler: vi.fn().mockResolvedValue(true),
  upsertOutboxScheduler: vi.fn().mockResolvedValue(undefined),
  outboxSchedulerCount: vi.fn().mockResolvedValue(1),
  close: vi.fn().mockResolvedValue(undefined),
  quit: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('@queues/queue-registry', () => ({
  createQueueRegistry: () => ({
    orderProcessing: { close: state.close },
    notifications: { close: state.close },
    shipping: { close: state.close },
    inventoryAlerts: {
      close: state.close,
      upsertJobScheduler: state.upsertJobScheduler
    },
    refunds: { close: state.close },
    analytics: { close: state.close },
    cartCleanup: {
      close: state.close,
      upsertJobScheduler: state.upsertCartCleanupScheduler
    },
    reconciliation: {
      close: state.close,
      upsertJobScheduler: state.upsertReconciliationScheduler,
      removeJobScheduler: state.removeReconciliationScheduler
    },
    outboxDispatch: {
      close: state.close,
      upsertJobScheduler: state.upsertOutboxScheduler,
      getJobSchedulersCount: state.outboxSchedulerCount,
      isPaused: async () => false
    }
  })
}));

import * as alertModule from '@modules/notifications/notification-failure-alert';
import { registerBullmqPlugin } from './bullmq.plugin';

describe('registerBullmqPlugin', () => {
  it('upserts inventory and cart cleanup schedulers on startup', async () => {
    const immediateSpy = vi
      .spyOn(globalThis, 'setImmediate')
      .mockImplementation(((callback: (...args: unknown[]) => void, ...args: unknown[]) => {
        callback(...args);
        return 0 as unknown as NodeJS.Immediate;
      }) as typeof setImmediate);

    const hooks: Array<(instance: FastifyInstance) => Promise<void>> = [];
    const fastify = {
      redis: {
        duplicate: () => ({
          quit: state.quit,
          on: vi.fn()
        })
      },
      log: {
        info: vi.fn(),
        error: vi.fn()
      },
      decorate: vi.fn(),
      addHook: vi.fn((_name: string, hook: (instance: FastifyInstance) => Promise<void>) => {
        hooks.push(hook);
      })
    } as unknown as FastifyInstance;

    await registerBullmqPlugin(fastify);

    await vi.waitFor(() => {
      expect(state.upsertCartCleanupScheduler).toHaveBeenCalledWith(
        'cart-cleanup:purge-expired-refresh-tokens',
        { pattern: '0 3 * * *' },
        { name: 'purge-expired-refresh-tokens', data: {} }
      );
    });

    expect(state.upsertJobScheduler).toHaveBeenCalledWith(
      'inventory-alerts:check-low-stock',
      { every: 60 * 60 * 1000 },
      { name: 'check-low-stock', data: {} }
    );
    expect(state.upsertCartCleanupScheduler).toHaveBeenCalledWith(
      'cart-cleanup:delete-expired-guest-carts',
      { pattern: '0 2 * * *' },
      { name: 'delete-expired-guest-carts', data: {} }
    );
    expect(state.upsertCartCleanupScheduler).toHaveBeenCalledWith(
      'cart-cleanup:purge-expired-idempotency-records',
      { pattern: '0 3 * * *' },
      { name: 'purge-expired-idempotency-records', data: {} }
    );
    expect(state.upsertCartCleanupScheduler).toHaveBeenCalledWith(
      'cart-cleanup:purge-published-outbox-messages',
      { pattern: '0 4 * * 0' },
      { name: 'purge-published-outbox-messages', data: {} }
    );
    expect(state.upsertCartCleanupScheduler).toHaveBeenCalledWith(
      'cart-cleanup:purge-expired-refresh-tokens',
      { pattern: '0 3 * * *' },
      { name: 'purge-expired-refresh-tokens', data: {} }
    );
    await vi.waitFor(() => {
      expect(state.upsertReconciliationScheduler).toHaveBeenCalledWith(
        'reconciliation:reclaim-stuck-webhook-inbox',
        { every: 5 * 60 * 1000 },
        { name: 'reclaim-stuck-webhook-inbox', data: {} }
      );
    });
    // Often, because codes and order messages wait for it, and so with a limit on what is kept.
    expect(state.upsertOutboxScheduler).toHaveBeenCalledWith(
      'outbox-dispatch:publish-pending',
      { every: 2 * 1000 },
      {
        name: 'publish-pending',
        data: {},
        opts: { removeOnComplete: { age: 86400, count: 500 }, removeOnFail: { age: 604800, count: 500 } }
      }
    );
    expect(hooks.length).toBe(1);

    immediateSpy.mockRestore();
  });
});

describe('registerBullmqPlugin — Razorpay capture reconciliation scheduler', () => {
  async function register(): Promise<void> {
    const immediateSpy = vi
      .spyOn(globalThis, 'setImmediate')
      .mockImplementation(((callback: (...args: unknown[]) => void, ...args: unknown[]) => {
        callback(...args);
        return 0 as unknown as NodeJS.Immediate;
      }) as typeof setImmediate);
    const fastify = {
      redis: { duplicate: () => ({ quit: state.quit, on: vi.fn() }) },
      log: { info: vi.fn(), error: vi.fn() },
      decorate: vi.fn(),
      addHook: vi.fn()
    } as unknown as FastifyInstance;
    await registerBullmqPlugin(fastify);
    await vi.waitFor(() => {
      expect(fastify.log.info).toHaveBeenCalledWith('BullMQ job schedulers registered');
    });
    immediateSpy.mockRestore();
  }

  beforeEach(() => {
    state.upsertReconciliationScheduler.mockClear();
    state.removeReconciliationScheduler.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('schedules razorpay-capture-reconcile every 30 minutes when Razorpay is the provider', async () => {
    vi.stubEnv('PAYMENT_PROVIDER', 'razorpay');
    vi.stubEnv('RAZORPAY_RECONCILE_ENABLED', '');

    await register();

    expect(state.upsertReconciliationScheduler).toHaveBeenCalledWith(
      'reconciliation:razorpay-capture-reconcile',
      { every: 30 * 60 * 1000 },
      { name: 'razorpay-capture-reconcile', data: {} }
    );
    expect(state.removeReconciliationScheduler).not.toHaveBeenCalled();
  });

  it('removes the schedule when the flag is off', async () => {
    vi.stubEnv('PAYMENT_PROVIDER', 'razorpay');
    vi.stubEnv('RAZORPAY_RECONCILE_ENABLED', 'false');

    await register();

    expect(state.removeReconciliationScheduler).toHaveBeenCalledWith('reconciliation:razorpay-capture-reconcile');
    expect(state.upsertReconciliationScheduler).not.toHaveBeenCalledWith(
      'reconciliation:razorpay-capture-reconcile',
      expect.anything(),
      expect.anything()
    );
  });

  it('removes the schedule for non-Razorpay providers', async () => {
    vi.stubEnv('PAYMENT_PROVIDER', 'cod');

    await register();

    expect(state.removeReconciliationScheduler).toHaveBeenCalledWith('reconciliation:razorpay-capture-reconcile');
  });
});

describe('registerBullmqPlugin — schedules lost by Redis', () => {
  it('registers the rest when registration stopped after the outbox schedule (QX-4)', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const fastify = {
      redis: { duplicate: () => ({ quit: state.quit, on: vi.fn() }) },
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      decorate: vi.fn(),
      addHook: vi.fn()
    } as unknown as FastifyInstance;
    const stored = new Set<string>();
    state.outboxSchedulerCount.mockClear();
    state.upsertReconciliationScheduler
      .mockReset()
      .mockImplementationOnce(async (id: string) => void stored.add(id))
      .mockRejectedValueOnce(new Error('Connection is closed.'))
      .mockImplementation(async (id: string) => void stored.add(id));
    vi.stubEnv('PAYMENT_PROVIDER', 'razorpay');

    await registerBullmqPlugin(fastify);
    await vi.waitFor(() => expect(fastify.log.error).toHaveBeenCalled());
    const tick = setIntervalSpy.mock.calls.find(([, everyMs]) => everyMs === 30_000)?.[0] as () => void;
    setIntervalSpy.mockRestore();
    expect([...stored]).toEqual(['reconciliation:run-order-lifecycle-check']);

    tick();
    await vi.waitFor(() => expect(stored).toContain('reconciliation:reclaim-stuck-webhook-inbox'));
    expect(stored).toContain('reconciliation:razorpay-capture-reconcile');

    // Complete now: the next check leaves them alone.
    await vi.waitFor(() => expect(fastify.log.info).toHaveBeenCalledWith('BullMQ job schedulers registered'));
    state.upsertReconciliationScheduler.mockClear();
    tick();
    await vi.waitFor(() => expect(state.outboxSchedulerCount).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setImmediate(resolve));
    expect(state.upsertReconciliationScheduler).not.toHaveBeenCalled();

    state.outboxSchedulerCount.mockClear();
    state.upsertReconciliationScheduler.mockReset().mockResolvedValue(undefined);
    vi.unstubAllEnvs();
  });

  it('registers every schedule again when Redis has none, and leaves them alone otherwise', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const fastify = {
      redis: { duplicate: () => ({ quit: state.quit, on: vi.fn() }) },
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      decorate: vi.fn(),
      addHook: vi.fn()
    } as unknown as FastifyInstance;
    const upserts = [
      state.upsertJobScheduler,
      state.upsertCartCleanupScheduler,
      state.upsertReconciliationScheduler,
      state.upsertOutboxScheduler
    ];
    const registered = () => upserts.map((upsert) => upsert.mock.calls.map((args) => (args as unknown[])[0] as string));
    upserts.forEach((upsert) => upsert.mockClear());
    await registerBullmqPlugin(fastify);
    await vi.waitFor(() => expect(fastify.log.info).toHaveBeenCalledWith('BullMQ job schedulers registered'));
    const atStart = registered();
    const tick = setIntervalSpy.mock.calls.find(([, everyMs]) => everyMs === 30_000)?.[0] as () => void;
    setIntervalSpy.mockRestore();
    upserts.forEach((upsert) => upsert.mockClear());

    tick();
    await vi.waitFor(() => expect(state.outboxSchedulerCount).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setImmediate(resolve));
    expect(registered().flat()).toEqual([]);

    state.outboxSchedulerCount.mockResolvedValueOnce(0);
    tick();
    await vi.waitFor(() => expect(registered()).toEqual(atStart));
    expect(atStart.flat()).toContain('outbox-dispatch:publish-pending');
  });
});

describe('registerBullmqPlugin — workers that do not run', () => {
  it('mails about an outbox row that nobody has taken for 5 minutes', async () => {
    const alert = vi.spyOn(alertModule, 'sendTechnicalFailureAlert').mockResolvedValue('sent');
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const row = { updatedAt: new Date(), lockedUntil: null };
    const fastify = {
      prisma: {
        maintenanceState: { findUnique: async () => null },
        outboxMessage: { findFirst: async () => row, count: async () => 1 }
      },
      redis: { duplicate: () => ({ quit: state.quit, on: vi.fn() }), get: async () => null, set: async () => 'OK' },
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      decorate: vi.fn(),
      addHook: vi.fn()
    } as unknown as FastifyInstance;
    await registerBullmqPlugin(fastify);
    const tick = setIntervalSpy.mock.calls.find(([, everyMs]) => everyMs === 30_000)?.[0] as () => void;

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 6 * 60 * 1000);
      tick();
      await vi.waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
      expect(alert).toHaveBeenCalledWith(
        expect.objectContaining({ template: 'WorkersNotRunning', failureStage: 'CORE_LOGIC' })
      );
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
});
