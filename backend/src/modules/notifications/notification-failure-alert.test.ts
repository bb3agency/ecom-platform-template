import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { PrismaClient } from '@prisma/client';

/** One Redis for every process under test: the keys outlive a module reset. */
const redis = vi.hoisted(() => ({ keys: new Map<string, number>(), down: false }));
vi.mock('ioredis', () => ({
  default: class {
    on() {}
    disconnect() {}
    async connect() {
      if (redis.down) throw new Error('connect ECONNREFUSED 127.0.0.1:6379');
    }
    async set(key: string, _value: string, _px: 'PX', ttlMs: number, _nx: 'NX') {
      if ((redis.keys.get(key) ?? 0) > Date.now()) return null;
      redis.keys.set(key, Date.now() + ttlMs);
      return 'OK';
    }
    async del(key: string) {
      redis.keys.delete(key);
    }
  }
}));

import { ResendAdapter } from './adapters/resend.adapter';
import {
  keepAlertAudienceKnown,
  resetTechnicalFailureAlertState,
  sendLowStockAlert,
  sendStoreSetupReminder,
  sendTechnicalFailureAlert,
  type TechnicalFailureAlertInput
} from './notification-failure-alert';

const findSecrets = vi.fn();
const findOpsUsers = vi.fn();
const prisma = {
  opsConfigSecret: { findMany: findSecrets },
  opsUser: { findMany: findOpsUsers },
  user: { findMany: vi.fn(async () => []) },
  storeSettings: { findUnique: vi.fn(async () => ({ storeName: 'Store', websiteUrl: 'https://store.test' })) }
} as unknown as PrismaClient;

const alert = (overrides: Partial<TechnicalFailureAlertInput> = {}) =>
  sendTechnicalFailureAlert({
    prisma,
    template: 'OutboxDispatch',
    channel: 'UNKNOWN',
    recipient: 'system',
    errorMessage: 'connect ECONNREFUSED',
    failureStage: 'OUTBOX_DISPATCH',
    domain: 'workers',
    component: 'outbox',
    ...overrides
  });

describe('technical failure alerts', () => {
  let send: MockInstance<ResendAdapter['sendEmail']>;
  const sentMessages = () =>
    (send as import('vitest').Mock).mock.calls.map(
      (call) => String((call[0] as { data: Record<string, unknown> }).data.errorMessage)
    );

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-22T10:00:00.000Z') });
    resetTechnicalFailureAlertState();
    redis.keys.clear();
    redis.down = false;
    vi.stubEnv('REDIS_URL', 'redis://redis.test:6379');
    vi.stubEnv('RESEND_API_KEY', 're_env_key');
    vi.stubEnv('RESEND_FROM', 'alerts@store.test');
    findSecrets.mockReset().mockResolvedValue([]);
    findOpsUsers.mockReset().mockResolvedValue([{ email: 'ops@store.test' }]);
    send = vi.spyOn(ResendAdapter.prototype, 'sendEmail').mockResolvedValue({ providerPayload: {} });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('sends when the Resend key exists only in the environment', async () => {
    await alert();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('reports a failure that carries no message instead of failing itself', async () => {
    // Code can throw something that is not an Error; the caller does not wait for this promise.
    await expect(alert({ errorMessage: undefined as unknown as string })).resolves.toBe('sent');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('falls back to the environment when the stored key cannot be read or decrypted', async () => {
    findSecrets.mockResolvedValueOnce([{ secretKey: 'RESEND_API_KEY', encryptedValue: 'not-decryptable' }]);
    await alert({ component: 'a' });
    findSecrets.mockRejectedValueOnce(new Error('db down'));
    await alert({ component: 'b' });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('still reports a database outage, using the last known recipients', async () => {
    await alert({ component: 'before' });
    findSecrets.mockRejectedValue(new Error('db down'));
    findOpsUsers.mockRejectedValue(new Error('db down'));
    await alert({ component: 'during' });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('does not open a cooldown when every send failed', async () => {
    send.mockRejectedValueOnce(new Error('Resend request failed: 500'));
    await alert();
    await alert();
    await alert();
    // Attempt 1 failed, attempt 2 got through, attempt 3 is a genuine repeat.
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('tells the caller whether the alert went out, so a one-time alert can be tried again', async () => {
    send.mockRejectedValueOnce(new Error('Resend request failed: 500'));
    expect(await alert()).toBe('failed');
    expect(await alert()).toBe('sent');
    expect(await alert()).toBe('suppressed');
    const crash = { failureStage: 'PROCESS_RESTART', processCrash: true } as const;
    send.mockRejectedValueOnce(new Error('Resend request failed: 500'));
    expect(await alert(crash)).toBe('failed');
    expect(await alert(crash)).toBe('sent');
    expect(await alert(crash)).toBe('suppressed');
    vi.stubEnv('RESEND_API_KEY', '');
    expect(await alert({ template: 'Other' })).toBe('unconfigured');
  });

  it('caps a storm of terminal failures and accounts for every one in a digest', async () => {
    await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        alert({
          failureStage: 'WORKER_TERMINAL',
          terminalFailure: true,
          jobName: 'send-sms',
          jobId: `sms-${i}`,
          errorMessage: `MSG91 timeout for request ${1000 + i}`
        })
      )
    );
    expect(send).toHaveBeenCalledTimes(5);

    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);

    expect(send).toHaveBeenCalledTimes(6);
    const digest = sentMessages()[5]!;
    expect(digest).toContain('35 more occurrence(s)');
    expect(digest).toContain('job sms-5');
    expect(digest).toContain('job sms-39');
  });

  it('never holds back the first alert of a different failure during a storm', async () => {
    const terminal = { failureStage: 'WORKER_TERMINAL', terminalFailure: true } as const;
    for (let i = 0; i < 20; i += 1) await alert({ ...terminal, errorMessage: 'provider timeout' });
    send.mockClear();

    await alert({ ...terminal, errorMessage: 'refund amount mismatch' });
    await alert({ ...terminal, errorMessage: 'provider timeout', jobName: 'initiate-razorpay-refund' });
    await alert({ template: 'SomethingElse' });

    expect(send).toHaveBeenCalledTimes(3);
  });

  describe('the database cannot be reached (QX-2)', () => {
    // What Prisma really throws when the server is stopped, cuts the connection or stops answering.
    const outageErrors = [
      "\nInvalid `prisma.product.findMany()` invocation:\n\n\nCan't reach database server at `postgres:5432`\n\nPlease make sure your database server is running at `postgres:5432`.",
      "Can't reach database server at `postgres:5432`",
      '\nInvalid `prisma.cart.findFirst()` invocation:\n\n\nServer has closed the connection.',
      '\nInvalid `prisma.order.count()` invocation:\n\n\nTimed out fetching a new connection from the connection pool. More info: http://pris.ly/d/connection-pool (Current connection pool timeout: 10, connection limit: 5)',
      'Transaction API error: Unable to start a transaction in the given time.',
      'Error querying the database: FATAL: the database system is shutting down'
    ];
    const routeAlert = (route: string, errorMessage: string): Partial<TechnicalFailureAlertInput> => ({
      failureStage: 'ROUTE_HANDLER',
      template: 'RouteHandlerFailure',
      component: 'unhandled-error-handler',
      method: 'GET',
      route,
      errorMessage
    });
    const databaseDown = () => {
      findSecrets.mockRejectedValue(new Error(outageErrors[1]));
      findOpsUsers.mockRejectedValue(new Error(outageErrors[1]));
    };
    /** The alert module as a second process has it: own memory, same Redis. */
    async function otherProcess() {
      vi.resetModules();
      const adapter = await import('./adapters/resend.adapter');
      const module = await import('./notification-failure-alert');
      const otherSend = vi.spyOn(adapter.ResendAdapter.prototype, 'sendEmail').mockResolvedValue({ providerPayload: {} });
      return { module, otherSend };
    }

    it('sends one mail per person at once, however many routes and jobs fail', async () => {
      findOpsUsers.mockResolvedValue([{ email: 'a@store.test' }, { email: 'b@store.test' }]);
      const stop = keepAlertAudienceKnown(prisma);
      await vi.advanceTimersByTimeAsync(0);
      databaseDown();

      for (let round = 0; round < 3; round += 1) {
        await Promise.all(
          outageErrors.flatMap((message, i) => [
            alert(routeAlert(`/api/v1/route-${'abcdef'[i]}`, message)),
            alert({ component: `component-${'abcdef'[i]}`, errorMessage: message }),
            // A job a schedule runs again by itself.
            alert({
              failureStage: 'WORKER_TERMINAL',
              terminalFailure: true,
              jobName: 'publish-pending',
              jobId: `repeat:outbox-dispatch:publish-pending:17${round}${i}`,
              errorMessage: message
            })
          ])
        );
      }
      expect((send as import('vitest').Mock).mock.calls.map((call) => (call[0] as { to: string }).to).sort()).toEqual([
        'a@store.test',
        'b@store.test'
      ]);

      // Nothing follows once the outage is over.
      await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
      expect(send).toHaveBeenCalledTimes(2);
      stop();
    });

    it('sends one mail for the API and the worker process together, and again while it still lasts', async () => {
      const { module, otherSend } = await otherProcess();
      await alert({ component: 'before' });
      await module.sendTechnicalFailureAlert({ ...workerAlert('before'), prisma });
      send.mockClear();
      otherSend.mockClear();
      databaseDown();

      const total = () => (send as import('vitest').Mock).mock.calls.length + otherSend.mock.calls.length;
      const failEverywhere = () =>
        Promise.all([
          alert(routeAlert('/api/v1/products', outageErrors[0]!)),
          module.sendTechnicalFailureAlert({ ...workerAlert(outageErrors[1]!), prisma })
        ]);
      for (let minute = 0; minute < 14; minute += 1) {
        await failEverywhere();
        await vi.advanceTimersByTimeAsync(60_000);
      }
      expect(total()).toBe(1);

      await vi.advanceTimersByTimeAsync(2 * 60_000);
      await failEverywhere();
      expect(total()).toBe(2);
      module.resetTechnicalFailureAlertState();
    });

    const workerAlert = (errorMessage: string) =>
      ({
        template: 'Reconciliation',
        channel: 'UNKNOWN',
        recipient: 'system',
        failureStage: 'CORE_LOGIC',
        domain: 'workers',
        component: 'reconciliation',
        errorMessage
      }) as const;

    it('lets the other process send when the first one could not', async () => {
      const { module, otherSend } = await otherProcess();
      await alert({ component: 'before' });
      await module.sendTechnicalFailureAlert({ ...workerAlert('before'), prisma });
      send.mockClear();
      otherSend.mockClear();
      databaseDown();

      send.mockRejectedValue(new Error('Resend request failed: 500'));
      await alert(routeAlert('/api/v1/products', outageErrors[0]!));
      await module.sendTechnicalFailureAlert({ ...workerAlert(outageErrors[1]!), prisma });
      expect(otherSend).toHaveBeenCalledTimes(1);
      module.resetTechnicalFailureAlertState();
    });

    it('is still reported when Redis is away too', async () => {
      await alert({ component: 'before' });
      send.mockClear();
      databaseDown();
      redis.down = true;
      await alert(routeAlert('/api/v1/products', outageErrors[0]!));
      await alert(routeAlert('/api/v1/cart', outageErrors[2]!));
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('is reported by a process that never sent an alert before', async () => {
      const stop = keepAlertAudienceKnown(prisma);
      await vi.advanceTimersByTimeAsync(0);
      databaseDown();
      await alert(routeAlert('/api/v1/products', outageErrors[0]!));
      expect(send).toHaveBeenCalledTimes(1);
      stop();
    });

    it('does not hide other failures, nor work that is lost because of it', async () => {
      await alert(routeAlert('/api/v1/products', outageErrors[0]!));
      send.mockClear();

      await alert(routeAlert('/api/v1/products', 'Cannot read properties of undefined'));
      await alert(routeAlert('/api/v1/cart', 'Cannot read properties of undefined'));
      expect(send).toHaveBeenCalledTimes(2);
      send.mockClear();

      for (const jobId of ['refund-order-a', 'refund-order-b']) {
        await alert({
          failureStage: 'WORKER_TERMINAL',
          terminalFailure: true,
          jobName: 'initiate-razorpay-refund',
          jobId,
          errorMessage: outageErrors[1]!
        });
      }
      expect(send).toHaveBeenCalledTimes(2);
    });
  });

  it('mails once per 15 minutes about a process that crashes after every start', async () => {
    const crash = (component: string) => {
      resetTechnicalFailureAlertState(); // A new process has no memory of the last one.
      return alert({ failureStage: 'PROCESS_RESTART', component, processCrash: true, terminalFailure: true });
    };
    send.mockRejectedValueOnce(new Error('Resend request failed: 500'));
    await crash('worker-process');
    for (let start = 0; start < 5; start += 1) await crash('worker-process');
    expect(sentMessages()).toHaveLength(2); // The refused one and the one that got out.
    await crash('api-process');
    expect(sentMessages()).toHaveLength(3);
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await crash('worker-process');
    expect(sentMessages()).toHaveLength(4);
  });

  it('tells the low-stock caller whether anybody was reached', async () => {
    const items = [{ sku: 'SKU-1', quantity: 1, lowStockThreshold: 5 }];
    await expect(sendLowStockAlert({ prisma, items })).resolves.toBe('sent');
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({ template: 'LowStockAlert', data: expect.objectContaining({ items }) })
    );
    send.mockRejectedValueOnce(new Error('rejected'));
    await expect(sendLowStockAlert({ prisma, items })).resolves.toBe('failed');
    vi.stubEnv('RESEND_API_KEY', '');
    await expect(sendLowStockAlert({ prisma, items })).resolves.toBe('unconfigured');
  });

  it('does not write to the audit placeholder, and reaches nobody when it is the only row', async () => {
    const items = [{ sku: 'SKU-1', quantity: 1, lowStockThreshold: 5 }];
    findOpsUsers.mockResolvedValue([{ email: 'ops-system@local.internal' }, { email: 'ops@store.test' }]);
    await expect(sendLowStockAlert({ prisma, items })).resolves.toBe('sent');
    expect(send.mock.calls.map(([message]) => message.to)).toEqual(['ops@store.test']);

    send.mockClear();
    findOpsUsers.mockResolvedValue([{ email: 'ops-system@local.internal' }]);
    await expect(sendLowStockAlert({ prisma, items })).resolves.toBe('unconfigured');
    await alert();
    expect(send).not.toHaveBeenCalled();
  });

  describe('ADMIN_ALERT_EMAIL', () => {
    const recipients = () => send.mock.calls.map(([message]) => message.to);

    beforeEach(() => {
      vi.stubEnv('ADMIN_ALERT_EMAIL', ' Owner@store.test ');
    });

    it('receives the alert when no staff member can', async () => {
      findOpsUsers.mockResolvedValue([]);
      await alert();
      expect(recipients()).toEqual(['owner@store.test']);
    });

    it('receives the alert when the staff list cannot be read and none is remembered', async () => {
      findOpsUsers.mockRejectedValue(new Error('db down'));
      await alert();
      expect(recipients()).toEqual(['owner@store.test']);
    });

    it('receives nothing while there is a staff recipient, remembered or read', async () => {
      await alert({ component: 'before' });
      findOpsUsers.mockRejectedValue(new Error('db down'));
      await alert({ component: 'during' });
      expect(recipients()).toEqual(['ops@store.test', 'ops@store.test']);
    });

    it('is not used with the sample address of .env.example', async () => {
      vi.stubEnv('ADMIN_ALERT_EMAIL', 'admin@example.com');
      findOpsUsers.mockResolvedValue([]);
      await alert();
      expect(send).not.toHaveBeenCalled();
    });
  });

  it('passes the saved store name on, for the header and footer of the email', async () => {
    await expect(sendStoreSetupReminder({ prisma, missing: [] })).resolves.toBe('sent');
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: { missing: [], clientName: 'Store', websiteUrl: 'https://store.test', storeName: 'Store' }
      })
    );
  });

  it('identifies an unnamed store by its deployed address, with no config marker', async () => {
    vi.stubEnv('STOREFRONT_URL', 'https://sweets.test');
    (prisma.storeSettings.findUnique as unknown as import('vitest').Mock).mockResolvedValueOnce(null);
    const missing = [{ label: 'Store Name', effect: 'x' }];
    await expect(sendStoreSetupReminder({ prisma, missing })).resolves.toBe('sent');
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        template: 'StoreSetupIncomplete',
        data: { missing, clientName: 'sweets.test', websiteUrl: 'https://sweets.test' }
      })
    );
  });
});
