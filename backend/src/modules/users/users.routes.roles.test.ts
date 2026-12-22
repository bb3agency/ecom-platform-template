import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerUsersRoutes } from './users.routes';
import { UsersService } from './users.service';

function buildApp(role: 'CUSTOMER' | 'ADMIN') {
  const app = Fastify();
  const payload = { sub: 'user_1', role };
  app.decorateRequest('jwtVerify', async function jwtVerify(this: { user?: unknown }) {
    this.user = payload;
    return payload;
  } as never);
  app.setErrorHandler((error: { statusCode?: number; message: string; code?: string }, _request, reply) => {
    const statusCode = error.statusCode ?? 500;
    const details = { retryable: false, remediation: 'x' };
    void reply.status(statusCode).send({ success: false, error: { code: error.code ?? 'X', message: error.message, statusCode, details } });
  });
  return app;
}

describe('identifier change is for customers', () => {
  afterEach(() => vi.restoreAllMocks());

  it('refuses an admin token on both steps, and lets a customer through', async () => {
    const request = vi.spyOn(UsersService.prototype, 'requestIdentifierChange').mockRejectedValue(new Error('reached'));
    const verify = vi.spyOn(UsersService.prototype, 'verifyIdentifierChange').mockRejectedValue(new Error('reached'));
    const calls = [
      { url: '/api/v1/users/me/identifier/change/request', payload: { type: 'email', newValue: 'new@example.com' } },
      {
        url: '/api/v1/users/me/identifier/change/verify',
        payload: { type: 'email', currentOtp: '123456', newOtp: '123456' }
      }
    ];

    const admin = buildApp('ADMIN');
    await registerUsersRoutes(admin);
    for (const call of calls) {
      expect((await admin.inject({ method: 'POST', ...call })).statusCode).toBe(403);
    }
    expect(request).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
    await admin.close();

    const customer = buildApp('CUSTOMER');
    await registerUsersRoutes(customer);
    for (const call of calls) await customer.inject({ method: 'POST', ...call });
    expect(request).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledTimes(1);
    await customer.close();
  });
});
