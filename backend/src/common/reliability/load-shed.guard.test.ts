import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppError } from '@common/errors/app-error';
import {
  getLoadShedMode,
  invalidateLoadShedProcessCache,
  loadShedGuard,
  shouldBlockForMaintenance
} from './load-shed.guard';
import {
  resetMaintenanceStateForTests,
  MAINTENANCE_STATE_REDIS_KEY,
  type MaintenanceStateRecord
} from './maintenance-state';

type MockRequest = {
  method: string;
  url: string;
  routeOptions: { url: string };
  server: {
    redis: {
      get: ReturnType<typeof vi.fn>;
      set: ReturnType<typeof vi.fn>;
    };
    prisma: {
      maintenanceState: {
        findUnique: ReturnType<typeof vi.fn>;
      };
    };
  };
};

function buildRequest(
  route: string,
  method = 'GET',
  maintenanceStateRecord: MaintenanceStateRecord | null = null
): MockRequest {
  const redis = {
    get: vi.fn(async (key: string) => {
      if (key === MAINTENANCE_STATE_REDIS_KEY && maintenanceStateRecord) {
        return JSON.stringify(maintenanceStateRecord);
      }
      return null;
    }),
    set: vi.fn(async () => 'OK')
  };
  return {
    method,
    url: route,
    routeOptions: { url: route },
    server: {
      redis,
      prisma: {
        maintenanceState: {
          findUnique: vi.fn(async () =>
            maintenanceStateRecord && {
              ...maintenanceStateRecord,
              pendingUntil: maintenanceStateRecord.pendingUntil ? new Date(maintenanceStateRecord.pendingUntil) : null,
              activatedAt: maintenanceStateRecord.activatedAt ? new Date(maintenanceStateRecord.activatedAt) : null,
              setAt: new Date(maintenanceStateRecord.setAt),
              updatedAt: new Date(maintenanceStateRecord.updatedAt)
            }
          )
        }
      }
    }
  };
}

const NORMAL_STATE: MaintenanceStateRecord = {
  mode: 'normal',
  phase: null,
  pendingUntil: null,
  activatedAt: null,
  reason: null,
  setByOpsUserId: null,
  setAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString()
};

describe('load shed guard', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    invalidateLoadShedProcessCache();
    resetMaintenanceStateForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    invalidateLoadShedProcessCache();
    resetMaintenanceStateForTests();
  });

  it('allows always-allowed routes in emergency mode', async () => {
    vi.stubEnv('LOAD_SHED_MODE', 'emergency');
    invalidateLoadShedProcessCache();
    const request = buildRequest('/api/v1/health');

    await expect(loadShedGuard(request as never, {} as never)).resolves.toBeUndefined();
  });

  it('blocks non-critical admin routes in reduced mode', async () => {
    vi.stubEnv('LOAD_SHED_MODE', 'reduced');
    invalidateLoadShedProcessCache();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);
    const request = buildRequest('/api/v1/admin/dashboard/kpis');

    await expect(loadShedGuard(request as never, {} as never)).rejects.toBeInstanceOf(AppError);
  });

  it('blocks checkout mutations in emergency mode', async () => {
    vi.stubEnv('LOAD_SHED_MODE', 'emergency');
    invalidateLoadShedProcessCache();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);
    const request = buildRequest('/api/v1/orders', 'POST');

    await expect(loadShedGuard(request as never, {} as never)).rejects.toBeInstanceOf(AppError);
  });

  it('sheds by the durable mode and starts no new payment while doing so', async () => {
    const emergency = { ...NORMAL_STATE, mode: 'emergency' as const };
    const guard = (route: string) =>
      loadShedGuard(buildRequest(route, 'POST', emergency) as never, {} as never);

    expect(await getLoadShedMode(buildRequest('/api/v1/cart', 'GET', emergency) as never)).toBe('emergency');
    await expect(guard('/api/v1/payments/prepare-checkout')).rejects.toBeInstanceOf(AppError);
    // Money may already be captured here, so the order must still be recorded.
    await expect(guard('/api/v1/payments/confirm-prepaid')).resolves.toBeUndefined();
  });

  it('keeps shedding when the state cannot be read any more', async () => {
    const start = Date.now();
    await getLoadShedMode(buildRequest('/x', 'GET', { ...NORMAL_STATE, mode: 'emergency' }) as never);
    vi.spyOn(Date, 'now').mockReturnValue(start + 60_000);
    const request = buildRequest('/api/v1/orders', 'POST');
    request.server.prisma.maintenanceState.findUnique.mockRejectedValue(new Error('db down'));
    request.server.redis.get.mockRejectedValue(new Error('redis down'));

    await expect(loadShedGuard(request as never, {} as never)).rejects.toBeInstanceOf(AppError);
  });

  describe('maintenance mode', () => {
    const pendingState: MaintenanceStateRecord = {
      mode: 'maintenance',
      phase: 'pending',
      pendingUntil: new Date(Date.now() + 60_000).toISOString(),
      activatedAt: null,
      reason: 'planned',
      setByOpsUserId: 'ops-1',
      setAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const activeState: MaintenanceStateRecord = {
      ...pendingState,
      phase: 'active',
      activatedAt: new Date().toISOString()
    };

    it('blocks storefront catalogue when maintenance is active', async () => {
      const request = buildRequest('/api/v1/products/list', 'GET', activeState);
      invalidateLoadShedProcessCache();
      resetMaintenanceStateForTests();

      await expect(loadShedGuard(request as never, {} as never)).rejects.toBeInstanceOf(AppError);
    });

    it('allows ops routes when maintenance is active', async () => {
      const request = buildRequest('/api/v1/ops/load-shed', 'GET', activeState);
      invalidateLoadShedProcessCache();
      resetMaintenanceStateForTests();

      await expect(loadShedGuard(request as never, {} as never)).resolves.toBeUndefined();
    });

    it('allows /api/v1/maintenance/status when active so banner can poll', async () => {
      const request = buildRequest('/api/v1/maintenance/status', 'GET', activeState);
      invalidateLoadShedProcessCache();
      resetMaintenanceStateForTests();

      await expect(loadShedGuard(request as never, {} as never)).resolves.toBeUndefined();
    });

    it('allows webhooks during maintenance so providers can settle', async () => {
      const request = buildRequest('/api/v1/payments/webhook', 'POST', activeState);
      invalidateLoadShedProcessCache();
      resetMaintenanceStateForTests();

      await expect(loadShedGuard(request as never, {} as never)).resolves.toBeUndefined();
    });

    it('records an order that is already paid while maintenance is active, but starts no new checkout', async () => {
      const guard = (route: string) => loadShedGuard(buildRequest(route, 'POST', activeState) as never, {} as never);

      await expect(guard('/api/v1/payments/confirm-prepaid')).resolves.toBeUndefined();
      expect(shouldBlockForMaintenance(activeState, '/api/v1/payments/confirm-prepaid')).toBe(false);

      for (const route of [
        '/api/v1/orders',
        '/api/v1/cart/items',
        '/api/v1/payments/prepare-checkout',
        '/api/v1/payments/initiate',
        '/api/v1/payments/retry'
      ]) {
        await expect(guard(route), route).rejects.toBeInstanceOf(AppError);
        expect(shouldBlockForMaintenance(activeState, route), route).toBe(true);
      }
    });

    it('blocks new checkout mutations during pending phase', async () => {
      const request = buildRequest('/api/v1/orders', 'POST', pendingState);
      invalidateLoadShedProcessCache();
      resetMaintenanceStateForTests();

      await expect(loadShedGuard(request as never, {} as never)).rejects.toBeInstanceOf(AppError);
    });

    it('keeps payment verify reachable during pending so in-flight payments settle', async () => {
      const request = buildRequest('/api/v1/payments/verify', 'POST', pendingState);
      invalidateLoadShedProcessCache();
      resetMaintenanceStateForTests();

      await expect(loadShedGuard(request as never, {} as never)).resolves.toBeUndefined();
    });

    it('keeps payment retry reachable during pending so in-flight payments settle', async () => {
      const request = buildRequest('/api/v1/payments/retry', 'POST', pendingState);
      invalidateLoadShedProcessCache();
      resetMaintenanceStateForTests();

      await expect(loadShedGuard(request as never, {} as never)).resolves.toBeUndefined();
    });

    it('allows storefront reads during pending phase', async () => {
      // Pending = warning banner phase, the storefront still serves.
      const request = buildRequest('/api/v1/products/list', 'GET', pendingState);
      invalidateLoadShedProcessCache();
      resetMaintenanceStateForTests();

      await expect(loadShedGuard(request as never, {} as never)).resolves.toBeUndefined();
    });
  });

  describe('shouldBlockForMaintenance', () => {
    it('returns true for storefront paths under active maintenance', () => {
      const state: MaintenanceStateRecord = { ...NORMAL_STATE, mode: 'maintenance', phase: 'active' };
      expect(shouldBlockForMaintenance(state, '/products/list')).toBe(true);
      expect(shouldBlockForMaintenance(state, '/cart')).toBe(true);
      expect(shouldBlockForMaintenance(state, '/api/v1/orders')).toBe(true);
    });

    it('returns false for ops/health/webhooks/maintenance during active', () => {
      const state: MaintenanceStateRecord = { ...NORMAL_STATE, mode: 'maintenance', phase: 'active' };
      expect(shouldBlockForMaintenance(state, '/api/v1/ops/load-shed')).toBe(false);
      expect(shouldBlockForMaintenance(state, '/api/v1/health')).toBe(false);
      expect(shouldBlockForMaintenance(state, '/api/v1/payments/webhook')).toBe(false);
      expect(shouldBlockForMaintenance(state, '/api/v1/shipping/webhook')).toBe(false);
      expect(shouldBlockForMaintenance(state, '/api/v1/maintenance/status')).toBe(false);
    });

    it('returns false in pending phase (banner-only window)', () => {
      const state: MaintenanceStateRecord = {
        ...NORMAL_STATE,
        mode: 'maintenance',
        phase: 'pending',
        pendingUntil: new Date().toISOString()
      };
      expect(shouldBlockForMaintenance(state, '/products/list')).toBe(false);
    });

    it('returns false in normal mode', () => {
      expect(shouldBlockForMaintenance(NORMAL_STATE, '/products/list')).toBe(false);
    });
  });
});
