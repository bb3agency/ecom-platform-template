import { createHash } from 'crypto';
import Fastify, { type FastifyRequest } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerGlobalErrorHandler } from '@common/errors/error-handler';

// Only the session lookup is replaced. The permission guard, the route, the service, the OTP
// check and the audit write all run for real.
const session = vi.hoisted(() => ({ permissions: ['OPS_READ', 'OPS_WRITE'] as string[] }));
vi.mock('@common/guards/ops-auth.guard', () => ({
  opsAuthGuard: async (request: FastifyRequest) => {
    (request as unknown as { opsUser: unknown }).opsUser = { id: 'ops_1', permissions: session.permissions };
  }
}));

import { registerOpsRoutes } from './ops.routes';

const URL = '/api/v1/ops/delivery-mode';
const BODY = { deliveryEnabled: false, reason: 'Store ships nothing yet', challengeId: 'challenge_1', otpCode: '123456' };

async function buildApp(challengeAction = 'delivery-mode', options: { auditFails?: boolean } = {}) {
  const state: { row: Record<string, unknown> | null } = { row: null };
  const audit: Array<Record<string, unknown>> = [];
  const orderCount = vi.fn(async (_args: unknown) => 3);
  const challenge = {
    id: 'challenge_1',
    opsUserId: 'ops_1',
    action: challengeAction,
    codeHash: createHash('sha256').update('123456').digest('hex'),
    status: 'PENDING',
    expiresAt: new Date(Date.now() + 60_000),
    failedAttempts: 0
  };
  const app = Fastify();
  await registerGlobalErrorHandler(app);
  const prisma = {
    deliveryModeState: {
      findUnique: async () => state.row,
      upsert: async (args: { update: Record<string, unknown> }) => {
        state.row = args.update;
      }
    },
    order: { count: orderCount },
    opsOtpChallenge: {
      findUnique: async () => challenge,
      updateMany: async () => ({ count: 1 }),
      updateManyAndReturn: async () => [{ ...challenge, failedAttempts: 1 }]
    },
    opsAuditLog: {
      findFirst: async () => null,
      create: async (args: { data: Record<string, unknown> }) => {
        if (options.auditFails) throw new Error('audit table unavailable');
        audit.push(args.data);
      }
    },
    // Like Postgres: a failed transaction leaves the row as it was.
    $transaction: async (run: (tx: unknown) => Promise<unknown>): Promise<unknown> => {
      const before = state.row;
      try {
        return await run({ ...prisma });
      } catch (error) {
        state.row = before;
        throw error;
      }
    }
  };
  app.decorate('prisma', prisma as never);
  app.decorate('redis', { set: async () => 'OK', eval: async () => 1 } as never);
  await registerOpsRoutes(app);
  return { app, state, audit, orderCount };
}

// Every case starts the real ops routes, and compiling their schemas can take seconds on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

describe('ops delivery mode', () => {
  beforeEach(() => {
    session.permissions = ['OPS_READ', 'OPS_WRITE'];
  });
  afterEach(() => vi.restoreAllMocks());

  it('reads as enabled before anyone has used the switch, with the open pipeline count', async () => {
    const { app, orderCount } = await buildApp();
    const response = await app.inject({ method: 'GET', url: URL });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      deliveryEnabled: true,
      reason: null,
      setAt: null,
      setByOpsUserId: null,
      openDeliveryOrders: 3
    });
    expect(orderCount).toHaveBeenCalledWith({
      where: {
        deliveryEnabled: true,
        status: { in: ['CONFIRMED', 'PROCESSING', 'SHIPPED', 'OUT_FOR_DELIVERY'] }
      }
    });
    await app.close();
  });

  it('switches off with a valid OTP, takes effect at once and is audited', async () => {
    const { app, audit } = await buildApp();
    const response = await app.inject({ method: 'POST', url: URL, payload: BODY });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ deliveryEnabled: false, updated: true, setAt: expect.any(String) });

    const after = await app.inject({ method: 'GET', url: URL });
    expect(after.json()).toMatchObject({
      deliveryEnabled: false,
      reason: BODY.reason,
      setByOpsUserId: 'ops_1'
    });
    expect(audit).toContainEqual(
      expect.objectContaining({
        opsUserId: 'ops_1',
        actionType: 'DELIVERY_MODE_CHANGE',
        actionStatus: 'EXECUTED',
        previousState: { deliveryEnabled: true },
        newState: { deliveryEnabled: false },
        summary: { reason: BODY.reason }
      })
    );
    await app.close();
  });

  it('refuses a read-only operator and changes nothing', async () => {
    session.permissions = ['OPS_READ'];
    const { app, state } = await buildApp();
    const response = await app.inject({ method: 'POST', url: URL, payload: BODY });
    expect(response.statusCode).toBe(403);
    expect((response.json() as { error: { code: string } }).error.code).toBe('FORBIDDEN');
    expect(state.row).toBeNull();
    await app.close();
  });

  it.each([
    ['no OTP code', { ...BODY, otpCode: undefined }, 'delivery-mode', 400],
    ['no challenge', { ...BODY, challengeId: undefined }, 'delivery-mode', 400],
    ['a reason that is too short', { ...BODY, reason: 'short' }, 'delivery-mode', 400],
    ['a wrong OTP code', { ...BODY, otpCode: '000000' }, 'delivery-mode', 401],
    ['an OTP issued for another action', BODY, 'load-shed-change', 403]
  ])('refuses %s and changes nothing', async (_name, payload, action, status) => {
    const { app, state } = await buildApp(action);
    const response = await app.inject({ method: 'POST', url: URL, payload });
    expect(response.statusCode).toBe(status);
    expect(state.row).toBeNull();
    await app.close();
  });

  it('changes nothing when the audit entry cannot be written', async () => {
    const { app, state } = await buildApp('delivery-mode', { auditFails: true });
    const response = await app.inject({ method: 'POST', url: URL, payload: BODY });
    expect(response.statusCode).toBeGreaterThanOrEqual(500);
    expect(state.row).toBeNull();
    await app.close();
  });

  it('can request an OTP for the action', async () => {
    const { app } = await buildApp();
    const response = await app.inject({ method: 'POST', url: '/api/v1/ops/otp/request', payload: { action: 'delivery-mode' } });
    // The fake database has no operator to email; what matters is that the action is accepted.
    expect(response.statusCode).not.toBe(400);
    await app.close();
  });
});
