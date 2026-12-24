import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OrdersService } from './orders.service';

describe('OrdersService admin retrigger notification', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('leaves the channels to the settings of the store when none are given (JCON-7)', async () => {
    vi.stubEnv('RESEND_API_KEY', 'test');
    vi.stubEnv('RESEND_FROM', 'shop@test.local');
    const addNotification = vi.fn().mockResolvedValue(undefined);
    const fastify = {
      prisma: {
        order: {
          findUnique: vi.fn().mockResolvedValue({
            id: 'order_1',
            user: {
              email: 'customer@example.com',
              phone: '9999999999'
            }
          })
        },
        storeSettings: { findUnique: vi.fn().mockResolvedValue(null) },
        opsConfigSecret: { findMany: vi.fn().mockResolvedValue([]) }
      },
      queues: {
        notifications: {
          add: addNotification
        }
      }
    } as unknown as FastifyInstance;

    const service = new OrdersService(fastify);
    const result = await service.adminRetriggerNotification('order_1', {
      template: 'OrderConfirmed'
    });

    expect(addNotification).toHaveBeenCalledTimes(1);
    expect(addNotification).toHaveBeenCalledWith(
      'send-primary',
      {
        email: 'customer@example.com',
        phone: '9999999999',
        template: 'OrderConfirmed',
        data: { orderId: 'order_1' }
      },
      // Resend appends a per-invocation token so it always delivers (never deduped
      // against an earlier automatic send of the same status template).
      expect.objectContaining({
        jobId: expect.stringMatching(/^notifications-primary-order_1-OrderConfirmed-resend-/)
      })
    );
    expect(result).toEqual({
      orderId: 'order_1',
      template: 'OrderConfirmed',
      channels: [],
      queuedJobs: 1
    });
  });

  it('rejects EMAIL channel when customer email is missing', async () => {
    const addNotification = vi.fn().mockResolvedValue(undefined);
    const fastify = {
      prisma: {
        order: {
          findUnique: vi.fn().mockResolvedValue({
            id: 'order_2',
            user: {
              email: null,
              phone: '9999999999'
            }
          })
        }
      },
      queues: {
        notifications: {
          add: addNotification
        }
      }
    } as unknown as FastifyInstance;

    const service = new OrdersService(fastify);

    await expect(
      service.adminRetriggerNotification('order_2', {
        template: 'OrderConfirmed',
        channels: ['EMAIL']
      })
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR'
    });
    expect(addNotification).not.toHaveBeenCalled();
  });

  describe('without a template, from the order status', () => {
    const build = (status: string) => {
      const add = vi.fn().mockResolvedValue(undefined);
      const service = new OrdersService({
        prisma: {
          order: {
            findUnique: vi.fn().mockResolvedValue({
              id: 'order_1',
              orderNumber: 'ORD-1',
              status,
              user: { email: 'customer@example.com', phone: null }
            })
          }
        },
        queues: { notifications: { add } }
      } as unknown as FastifyInstance);
      return { service, add };
    };

    it.each(['PENDING_PAYMENT', 'REFUNDED'])('sends nothing for %s, because no message fits it', async (status) => {
      const { service, add } = build(status);
      await expect(
        service.adminRetriggerNotification('order_1', { channels: ['EMAIL'] })
      ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });
      expect(add).not.toHaveBeenCalled();
    });

    it.each([
      ['CONFIRMED', 'OrderConfirmed'],
      ['CANCELLED', 'OrderCancelled'],
      ['PAYMENT_FAILED', 'PaymentFailed']
    ])('still sends the %s message', async (status, template) => {
      const { service, add } = build(status);
      await service.adminRetriggerNotification('order_1', { channels: ['EMAIL'] });
      expect(add).toHaveBeenCalledWith('send-email', expect.objectContaining({ template }), expect.anything());
    });
  });
});
