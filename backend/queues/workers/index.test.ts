import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  repeatables: [] as Array<{ name: string; every: number | undefined }>,
  removed: [] as Array<{ name: string; every: number | undefined }>,
  paused: new Set<string>()
}));
const alertAudience = vi.hoisted(() => vi.fn());
const sendAlert = vi.hoisted(() => vi.fn(async (_alert: { template: string }): Promise<void> => undefined));
const closeRefunds = vi.hoisted(() => vi.fn(async (): Promise<void> => undefined));
const disconnectDatabase = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('bullmq', () => ({
  Queue: class {
    constructor(private readonly queueName: string) {}
    isPaused = async () => state.paused.has(this.queueName);
    resume = async () => void state.paused.delete(this.queueName);
    // Redis keeps one entry per repeating job.
    getJobSchedulersCount = async () => state.repeatables.length;
    close = async () => undefined;
    add = async (name: string, _data: unknown, options?: { repeat?: { every?: number } }) => {
      if (this.queueName === 'shipping') state.repeatables.push({ name, every: options?.repeat?.every });
    };
    removeRepeatable = async (name: string, repeat: { every?: number }) => {
      state.removed.push({ name, every: repeat.every });
    };
  }
}));
vi.mock('dotenv', () => ({ default: { config: () => undefined } }));
vi.mock('ioredis', () => ({ default: class { quit = async () => undefined; } }));
vi.mock('@common/redis/redis-connection', () => ({
  attachRedisErrorListener: vi.fn(),
  buildStandardRedisOptions: () => ({}),
  guardRedisDuplicate: () => ({ subscribe: async () => undefined, on: () => undefined, quit: async () => undefined }),
  installGuardedIORedisDuplicate: vi.fn(),
  waitForRedisReady: async () => undefined
}));
vi.mock('../../src/database/prisma.service', () => ({
  default: { storeSettings: { findUnique: async () => null }, $disconnect: disconnectDatabase }
}));
vi.mock('../../src/modules/ops/ops-config-runtime', () => ({
  applyOpsConfigRuntimeOverlay: async () => ({
    appliedKeys: [],
    skippedBootstrapKeys: [],
    skippedUnknownKeys: [],
    failedKeys: []
  })
}));
vi.mock('../../src/modules/notifications/notification-failure-alert', () => ({
  keepAlertAudienceKnown: alertAudience,
  sendStoreSetupReminder: async () => undefined,
  sendTechnicalFailureAlert: sendAlert
}));
vi.mock('../../src/modules/invoices/generate-credit-note', () => ({ adoptLegacyCreditNotes: async () => 0 }));
vi.mock('./worker-logging', () => ({ attachWorkerLogging: vi.fn() }));
vi.mock('./order-processing.worker', () => ({ createOrderProcessingWorker: () => ({ close: async () => undefined }) }));
vi.mock('./shipping.worker', () => ({ createShippingWorker: () => ({ close: async () => undefined }) }));
vi.mock('./notifications.worker', () => ({ createNotificationsWorker: () => ({ close: async () => undefined }) }));
vi.mock('./inventory-alerts.worker', () => ({ createInventoryAlertsWorker: () => ({ close: async () => undefined }) }));
vi.mock('./refunds.worker', () => ({ createRefundsWorker: () => ({ close: closeRefunds }) }));
vi.mock('./cart-cleanup.worker', () => ({ createCartCleanupWorker: () => ({ close: async () => undefined }) }));
vi.mock('./analytics.worker', () => ({ createAnalyticsWorker: () => ({ close: async () => undefined }) }));
vi.mock('./outbox-dispatch.worker', () => ({ createOutboxDispatchWorker: () => ({ close: async () => undefined }) }));
vi.mock('./reconciliation.worker', () => ({ createReconciliationWorker: () => ({ close: async () => undefined }) }));
vi.mock('./dead-letter.worker', () => ({ createDeadLetterWorker: () => ({ close: async () => undefined }) }));

/** Starts the worker process with the given courier credentials and returns its repeating shipping jobs. */
async function repeatingShippingJobs(env: Record<string, string>): Promise<typeof state.repeatables> {
  state.repeatables.length = 0;
  state.removed.length = 0;
  for (const key of ['DELHIVERY_API_KEY', 'SHIPROCKET_EMAIL', 'SHIPROCKET_PASSWORD']) vi.stubEnv(key, env[key] ?? '');
  vi.stubEnv('DATABASE_URL', 'postgresql://localhost/test');
  vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
  // The last thing a finished start does is to listen for process signals.
  const started = new Promise<void>((resolve) => {
    vi.spyOn(process, 'once').mockReturnValue(process);
    vi.spyOn(process, 'on').mockImplementation((event) => {
      if (event === 'uncaughtException') resolve();
      return process;
    });
  });
  vi.resetModules();
  await import('./index');
  await started;
  return state.repeatables;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('repeating shipping jobs', () => {
  const delhivery = { DELHIVERY_API_KEY: 'key' };
  const shiprocket = { SHIPROCKET_EMAIL: 'a@b.c', SHIPROCKET_PASSWORD: 'pw' };

  it.each([
    ['Delhivery', delhivery],
    ['Shiprocket', shiprocket],
    ['both couriers', { ...delhivery, ...shiprocket }]
  ])('poll the parcel statuses every 3 minutes for a store that uses %s', async (_label, env) => {
    const jobs = await repeatingShippingJobs(env);
    expect(jobs.filter((job) => job.name === 'poll-shipment-statuses')).toEqual([
      { name: 'poll-shipment-statuses', every: 3 * 60 * 1000 }
    ]);
    expect(state.removed).toEqual([{ name: 'poll-shipment-statuses', every: 30 * 60 * 1000 }]);
  });

  it('refresh the Shiprocket sign-in only for a store that uses Shiprocket', async () => {
    const names = (await repeatingShippingJobs(delhivery)).map((job) => job.name);
    expect(names).not.toContain('shiprocket-token-refresh');
  });

  it('are not started without a courier', async () => {
    expect(await repeatingShippingJobs({})).toEqual([]);
  });

  it('are registered again when Redis has lost them, and only then', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const jobs = await repeatingShippingJobs({ ...delhivery, ...shiprocket });
    const registered = [...jobs];
    const check = setIntervalSpy.mock.calls.find(([, everyMs]) => everyMs === 30_000)?.[0] as () => void;

    check();
    await new Promise((resolve) => setImmediate(resolve));
    expect(jobs).toEqual(registered);

    jobs.length = 0;
    check();
    await vi.waitFor(() => expect(jobs).toEqual(registered));
  });
});

it('a worker start resumes a queue that the restart left paused', async () => {
  state.paused.add('refunds');
  await repeatingShippingJobs({});
  expect(state.paused.has('refunds')).toBe(false);
});

it('a worker start reads who gets the alerts, so its first one can be about the database', async () => {
  alertAudience.mockClear();
  await repeatingShippingJobs({});
  expect(alertAudience).toHaveBeenCalledTimes(1);
});

it('a worker process that crashes gets its alert out before it closes the database', async () => {
  await repeatingShippingJobs({});
  const crash = vi.mocked(process.on).mock.calls.find(([event]) => String(event) === 'unhandledRejection')?.[1] as (
    reason: unknown
  ) => void;
  const steps: string[] = [];
  sendAlert.mockImplementationOnce(async (alert) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    steps.push(`alert ${alert.template}`);
  });
  disconnectDatabase.mockImplementationOnce(async () => void steps.push('database closed'));
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    steps.push(`exit ${code}`);
    return undefined as never;
  });

  crash(new Error('nobody awaited this'));
  await vi.waitFor(() => expect(steps).toHaveLength(3));
  expect(steps).toEqual(['alert WorkerUnhandledRejection', 'database closed', 'exit 1']);
});

describe('a worker process that is being stopped', () => {
  const handlers = async () => {
    await repeatingShippingJobs({});
    const exit = vi.spyOn(process, 'exit').mockReturnValue(undefined as never);
    return {
      exit,
      stop: vi.mocked(process.once).mock.calls.find(([event]) => event === 'SIGTERM')?.[1] as () => void,
      reject: vi.mocked(process.on).mock.calls.find(([event]) => String(event) === 'unhandledRejection')?.[1] as (
        reason: unknown
      ) => void
    };
  };

  it('finishes the running job although an error turns up meanwhile', async () => {
    const { exit, stop, reject } = await handlers();
    let finishJob = (): void => undefined;
    closeRefunds.mockImplementationOnce(() => new Promise((resolve) => (finishJob = resolve)));
    stop();
    reject(new Error('Connection is closed.'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(exit).not.toHaveBeenCalled();
    finishJob();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(0));
  });

  it('ends after 30 seconds although a job never finishes', async () => {
    const { exit, stop } = await handlers();
    closeRefunds.mockImplementationOnce(() => new Promise(() => undefined));
    vi.useFakeTimers();
    try {
      stop();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
