import { FastifyReply, FastifyRequest } from 'fastify';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { AppError } from '@common/errors/app-error';
import { OpsService } from '@modules/ops/ops.service';
import { opsAuthGuard } from './ops-auth.guard';
import { opsPermissionGuard } from './ops-permissions.guard';

type GuardedRequest = FastifyRequest & {
  opsUser?: { id: string; email: string; name: string; permissions: string[] };
};

function buildRequest(storedPermissions: string[]): GuardedRequest {
  vi.spyOn(OpsService.prototype, 'resolveBrowserSession').mockResolvedValue({
    opsUserId: 'ops_1',
    email: 'ops@example.com',
    name: 'Ops One',
    permissions: storedPermissions
  });

  return {
    method: 'GET',
    headers: { cookie: 'ops_session=opssess_token' },
    server: {
      prisma: {
        opsUser: {
          findUnique: vi.fn(async () => ({ isActive: true }))
        }
      }
    }
  } as unknown as GuardedRequest;
}

const reply = {} as unknown as FastifyReply;

describe('opsAuthGuard permission resolution', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exposes the session permission set verbatim — a read-only session stays read-only', async () => {
    const request = buildRequest(['OPS_READ']);

    await opsAuthGuard(request, reply);

    expect(request.opsUser?.permissions).toEqual(['OPS_READ']);
  });

  it('refuses an ops:write route for a session holding only OPS_READ', async () => {
    const request = buildRequest(['OPS_READ']);
    await opsAuthGuard(request, reply);

    await expect(opsPermissionGuard('ops:write')(request, reply)).rejects.toBeInstanceOf(AppError);
    await expect(opsPermissionGuard('ops:write')(request, reply)).rejects.toMatchObject({
      statusCode: 403
    });
  });

  it('accepts an ops:read route for a session holding only OPS_READ', async () => {
    const request = buildRequest(['OPS_READ']);
    await opsAuthGuard(request, reply);

    await expect(opsPermissionGuard('ops:read')(request, reply)).resolves.toBeUndefined();
  });

  it('accepts an ops:write route for a session that really holds OPS_WRITE', async () => {
    const request = buildRequest(['OPS_READ', 'OPS_WRITE']);
    await opsAuthGuard(request, reply);

    expect(request.opsUser?.permissions).toEqual(['OPS_READ', 'OPS_WRITE']);
    await expect(opsPermissionGuard('ops:write')(request, reply)).resolves.toBeUndefined();
  });

  it('treats an empty or unrecognised stored set as read-only, not as write', async () => {
    for (const stored of [[], ['OPS_APPROVE']]) {
      const request = buildRequest(stored);
      await opsAuthGuard(request, reply);

      expect(request.opsUser?.permissions).toEqual(['OPS_READ']);
      await expect(opsPermissionGuard('ops:write')(request, reply)).rejects.toBeInstanceOf(AppError);
      await expect(opsPermissionGuard('ops:read')(request, reply)).resolves.toBeUndefined();
    }
  });
});
