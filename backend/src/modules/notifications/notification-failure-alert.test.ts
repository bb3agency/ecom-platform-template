import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { ResendAdapter } from './adapters/resend.adapter';
import {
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
    await expect(alert({ errorMessage: undefined as unknown as string })).resolves.toBeUndefined();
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
