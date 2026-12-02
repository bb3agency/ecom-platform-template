import { Role } from '@prisma/client';
import { FastifyInstance, FastifyRequest } from 'fastify';
import { getCurrentUser } from '@common/decorators/current-user';
import { adminPermissionGuard } from '@common/guards/admin-permissions.guard';
import { jwtAuthGuard } from '@common/guards/jwt-auth.guard';
import { rolesGuard } from '@common/guards/roles.guard';
import { idempotencyOnSend, idempotencyPreHandler } from '@common/idempotency/idempotency';
import { routeRateLimitProfiles } from '@common/rate-limit/rate-limit-policies';
import { loadShedGuard } from '@common/reliability/load-shed.guard';
import {
  adminBulkUpdateInventorySchema,
  adminInventoryHistorySchema,
  listInventorySchema,
  lowStockSchema,
  updateInventorySchema
} from './inventory.schemas';
import { InventoryService } from './inventory.service';

/**
 * The admin behind a stock mutation, for the movement ledger's actor columns.
 *
 * @param request - Authenticated admin request (jwtAuthGuard has already run).
 * @returns `{ adminUserId }` taken from the access token's subject.
 */
function getStockActor(request: FastifyRequest): { adminUserId: string } {
  return { adminUserId: getCurrentUser(request).sub };
}

export async function registerInventoryRoutes(fastify: FastifyInstance): Promise<void> {
  const inventoryService = new InventoryService(fastify);
  const adminGuard = [jwtAuthGuard, rolesGuard(Role.ADMIN)];

  fastify.addHook('onSend', async (request, reply, payload) => {
    await idempotencyOnSend(request, reply, payload);
    return payload;
  });

  fastify.get(
    '/api/v1/admin/inventory',
    {
      schema: listInventorySchema,
      preHandler: [...adminGuard, adminPermissionGuard('inventory:read')],
      config: {
        rateLimit: routeRateLimitProfiles.adminRead
      }
    },
    async (request) => inventoryService.listInventory(request.query as never)
  );

  fastify.get(
    '/api/v1/admin/inventory/low-stock',
    {
      schema: lowStockSchema,
      preHandler: [...adminGuard, adminPermissionGuard('inventory:read')],
      config: {
        rateLimit: routeRateLimitProfiles.adminRead
      }
    },
    async (request) => inventoryService.listLowStock(request.query as never)
  );

  fastify.post(
    '/api/v1/admin/inventory/bulk-update',
    {
      schema: adminBulkUpdateInventorySchema,
      preHandler: [...adminGuard, adminPermissionGuard('inventory:write'), loadShedGuard, idempotencyPreHandler],
      config: {
        rateLimit: routeRateLimitProfiles.adminWrite
      }
    },
    async (request) => inventoryService.adminBulkUpdateInventory(request.body as never, getStockActor(request))
  );

  fastify.patch(
    '/api/v1/admin/inventory/:variantId',
    {
      schema: updateInventorySchema,
      preHandler: [...adminGuard, adminPermissionGuard('inventory:write'), loadShedGuard, idempotencyPreHandler],
      config: {
        rateLimit: routeRateLimitProfiles.adminWrite
      }
    },
    async (request) => {
      const params = request.params as { variantId: string };
      return inventoryService.updateInventory(params.variantId, request.body as never, getStockActor(request));
    }
  );

  fastify.get(
    '/api/v1/admin/inventory/history/:variantId',
    {
      schema: adminInventoryHistorySchema,
      preHandler: [...adminGuard, adminPermissionGuard('inventory:read')],
      config: {
        rateLimit: routeRateLimitProfiles.adminRead
      }
    },
    async (request) => {
      const params = request.params as { variantId: string };
      return inventoryService.adminGetInventoryHistory(params.variantId, request.query as never);
    }
  );

}

