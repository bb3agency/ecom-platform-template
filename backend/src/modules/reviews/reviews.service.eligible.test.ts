import { describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ReviewsService } from './reviews.service';

describe('ReviewsService.listReviewableProductsForOrder', () => {
  function buildFastify(overrides: {
    reviewsEnabled?: boolean;
    order: unknown;
    reviews?: Array<{ productId: string }>;
  }) {
    return {
      prisma: {
        storeSettings: {
          findUnique: vi.fn().mockResolvedValue({ reviewsEnabled: overrides.reviewsEnabled ?? true })
        },
        order: { findFirst: vi.fn().mockResolvedValue(overrides.order) },
        review: { findMany: vi.fn().mockResolvedValue(overrides.reviews ?? []) }
      }
    } as unknown as FastifyInstance;
  }

  it('returns distinct active products with already-reviewed flags', async () => {
    const fastify = buildFastify({
      order: {
        items: [
          { variant: { product: { id: 'p1', name: 'Honey', slug: 'honey', isActive: true } } },
          // duplicate product via a second variant — must be de-duplicated
          { variant: { product: { id: 'p1', name: 'Honey', slug: 'honey', isActive: true } } },
          { variant: { product: { id: 'p2', name: 'Ghee', slug: 'ghee', isActive: true } } },
          // inactive product is excluded
          { variant: { product: { id: 'p3', name: 'Old', slug: 'old', isActive: false } } }
        ]
      },
      reviews: [{ productId: 'p1' }]
    });

    const service = new ReviewsService(fastify);
    const result = await service.listReviewableProductsForOrder('user_1', 'order_1');

    expect(result.items).toEqual([
      { productId: 'p1', productName: 'Honey', productSlug: 'honey', alreadyReviewed: true },
      { productId: 'p2', productName: 'Ghee', productSlug: 'ghee', alreadyReviewed: false }
    ]);
  });

  it('returns empty when reviews are disabled (no order lookup)', async () => {
    const fastify = buildFastify({ reviewsEnabled: false, order: null });
    const service = new ReviewsService(fastify);

    const result = await service.listReviewableProductsForOrder('user_1', 'order_1');

    expect(result.items).toEqual([]);
    expect(fastify.prisma.order.findFirst).not.toHaveBeenCalled();
  });

  it('returns empty when the order is not the customer’s delivered order', async () => {
    const fastify = buildFastify({ order: null });
    const service = new ReviewsService(fastify);

    const result = await service.listReviewableProductsForOrder('user_1', 'order_1');

    expect(result.items).toEqual([]);
  });

  it.each([
    ['DELIVERED', true, true],
    ['CONFIRMED', true, false],
    ['CONFIRMED', false, true],
    ['CANCELLED', false, false],
    ['PENDING_PAYMENT', false, false]
  ])('order %s with deliveryEnabled=%s: reviewable=%s', async (status, deliveryEnabled, reviewable) => {
    const stored: Record<string, unknown> = { status, deliveryEnabled };
    // A small stand-in for the database: the order matches when every key of any OR branch does.
    const findFirst = async ({ where }: { where: Record<string, unknown> }) => {
      const branches = (where.OR as Array<Record<string, unknown>> | undefined) ?? [{ status: where.status }];
      return branches.some((branch) => Object.entries(branch).every(([key, value]) => stored[key] === value))
        ? { id: 'order_1', items: [{ variant: { product: { id: 'p1', name: 'Honey', slug: 'honey', isActive: true } } }] }
        : null;
    };
    const service = new ReviewsService({
      prisma: {
        storeSettings: { findUnique: async () => ({ reviewsEnabled: true }) },
        product: { findFirst: async () => ({ id: 'p1' }) },
        order: { findFirst },
        review: {
          findMany: async () => [],
          findUnique: async () => null,
          create: async () => ({
            id: 'review_1',
            userId: 'user_1',
            productId: 'p1',
            orderId: 'order_1',
            rating: 5,
            body: null,
            images: [],
            approved: false,
            createdAt: new Date(),
            updatedAt: new Date(),
            user: { id: 'user_1', firstName: null, lastName: null }
          })
        }
      }
    } as unknown as FastifyInstance);

    expect((await service.listReviewableProductsForOrder('user_1', 'order_1')).items).toHaveLength(reviewable ? 1 : 0);
    const create = service.createReview('user_1', { productId: 'p1', orderId: 'order_1', rating: 5 });
    if (reviewable) await expect(create).resolves.toMatchObject({ id: 'review_1' });
    else await expect(create).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
