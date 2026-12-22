import type { FastifyInstance } from 'fastify';
import { CouponType } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CouponsService } from './coupons.service';

/**
 * Regression: `Coupon.value` is one integer column shared by FLAT_AMOUNT_OFF (paise) and
 * PERCENTAGE_OFF (percent). An admin who means "₹500 off" but leaves the type on
 * PERCENTAGE_OFF used to store value = 500, which clamps the discount to the whole
 * subtotal — 100% off every order. Create, update AND clone must all refuse it.
 */

type CouponRow = {
  id: string;
  code: string;
  type: CouponType;
  value: number;
  minOrderPaise: number;
  maxUsesTotal: number | null;
  maxUsesPerUser: number | null;
  usesCount: number;
  isActive: boolean;
  validFrom: Date;
  validUntil: Date | null;
  applicableTo: null;
  createdBy: string | null;
  updatedBy: string | null;
  deletedAt: Date | null;
  deletedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
};

function couponRow(overrides: Partial<CouponRow> = {}): CouponRow {
  const now = new Date('2026-01-01T00:00:00.000Z');
  return {
    id: 'coupon_1',
    code: 'SAVE20',
    type: CouponType.PERCENTAGE_OFF,
    value: 20,
    minOrderPaise: 0,
    maxUsesTotal: null,
    maxUsesPerUser: null,
    usesCount: 0,
    isActive: true,
    validFrom: now,
    validUntil: null,
    applicableTo: null,
    createdBy: 'admin_1',
    updatedBy: null,
    deletedAt: null,
    deletedBy: null,
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

function createMockFastify(row: CouponRow | null = null): FastifyInstance {
  return {
    prisma: {
      coupon: {
        findMany: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
        create: vi.fn().mockResolvedValue(couponRow()),
        findUnique: vi.fn().mockResolvedValue(row),
        findFirst: vi.fn().mockResolvedValue(null),
        updateManyAndReturn: vi.fn().mockResolvedValue([couponRow()])
      },
      couponAuditLog: {
        create: vi.fn().mockResolvedValue({}),
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0)
      },
      user: { findMany: vi.fn().mockResolvedValue([]) },
      $transaction: vi.fn((promises) => Promise.all(promises))
    },
    redis: { set: vi.fn().mockResolvedValue('OK'), eval: vi.fn().mockResolvedValue(1) },
    log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
  } as unknown as FastifyInstance;
}

function expectPercentageRejection(error: unknown) {
  const err = error as {
    code: string;
    statusCode: number;
    details?: { fields?: Array<{ field: string; rule: string }> };
  };
  expect(err.code).toBe('VALIDATION_ERROR');
  expect(err.statusCode).toBe(400);
  expect(err.details?.fields?.[0]?.field).toBe('value');
  expect(err.details?.fields?.[0]?.rule).toBe('max:99');
}

describe('PERCENTAGE_OFF value cap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    CouponsService.cleanup();
  });

  it('rejects a percentage coupon above the cap on CREATE', async () => {
    const fastify = createMockFastify();
    const service = CouponsService.getInstance(fastify);
    await expect(
      service.adminCreateCoupon(
        { code: 'OOPS', type: CouponType.PERCENTAGE_OFF, value: 500, validFrom: '2026-01-01T00:00:00.000Z' },
        'admin_1'
      )
    ).rejects.toSatisfy((error: unknown) => {
      expectPercentageRejection(error);
      return true;
    });
    expect(fastify.prisma.coupon.create).not.toHaveBeenCalled();
  });

  it('rejects exactly 100 on CREATE — a free cart is a FLAT_AMOUNT_OFF decision, not a typo', async () => {
    const fastify = createMockFastify();
    const service = CouponsService.getInstance(fastify);
    await expect(
      service.adminCreateCoupon(
        { code: 'FREE', type: CouponType.PERCENTAGE_OFF, value: 100, validFrom: '2026-01-01T00:00:00.000Z' },
        'admin_1'
      )
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
    expect(fastify.prisma.coupon.create).not.toHaveBeenCalled();
  });

  it('accepts a FLAT_AMOUNT_OFF coupon whose value is a large paise amount', async () => {
    const fastify = createMockFastify();
    const service = CouponsService.getInstance(fastify);
    await expect(
      service.adminCreateCoupon(
        { code: 'FLAT500', type: CouponType.FLAT_AMOUNT_OFF, value: 50000, validFrom: '2026-01-01T00:00:00.000Z' },
        'admin_1'
      )
    ).resolves.toBeTruthy();
    expect(fastify.prisma.coupon.create).toHaveBeenCalled();
  });

  it('rejects a percentage coupon above the cap on UPDATE', async () => {
    const fastify = createMockFastify(couponRow());
    const service = CouponsService.getInstance(fastify);
    await expect(service.adminUpdateCoupon('coupon_1', { value: 500 }, 'admin_1')).rejects.toSatisfy(
      (error: unknown) => {
        expectPercentageRejection(error);
        return true;
      }
    );
    expect(fastify.prisma.coupon.updateManyAndReturn).not.toHaveBeenCalled();
  });

  it('rejects an UPDATE that only flips the TYPE onto a stored paise value', async () => {
    // The dangerous payload carries no `value` at all: the stored 50000 (₹500) becomes 50000%.
    const fastify = createMockFastify(couponRow({ type: CouponType.FLAT_AMOUNT_OFF, value: 50000 }));
    const service = CouponsService.getInstance(fastify);
    await expect(
      service.adminUpdateCoupon('coupon_1', { type: CouponType.PERCENTAGE_OFF }, 'admin_1')
    ).rejects.toSatisfy((error: unknown) => {
      expectPercentageRejection(error);
      return true;
    });
    expect(fastify.prisma.coupon.updateManyAndReturn).not.toHaveBeenCalled();
  });

  it('rejects a CLONE of a pre-existing out-of-range percentage coupon', async () => {
    // Validation on write cannot repair rows a client DB already holds; cloning one must
    // not launder it past the new check.
    const fastify = createMockFastify(couponRow({ value: 500 }));
    const service = CouponsService.getInstance(fastify);
    await expect(service.adminCloneCoupon('coupon_1', 'SAVE20COPY', 'admin_1')).rejects.toSatisfy(
      (error: unknown) => {
        expectPercentageRejection(error);
        return true;
      }
    );
    expect(fastify.prisma.coupon.create).not.toHaveBeenCalled();
  });

  it('still clones a healthy percentage coupon', async () => {
    const fastify = createMockFastify(couponRow({ value: 20 }));
    const service = CouponsService.getInstance(fastify);
    await expect(service.adminCloneCoupon('coupon_1', 'SAVE20COPY', 'admin_1')).resolves.toBeTruthy();
    expect(fastify.prisma.coupon.create).toHaveBeenCalled();
  });
});
