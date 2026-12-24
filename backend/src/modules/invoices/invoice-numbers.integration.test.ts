import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateInvoiceForOrder } from './generate-invoice';

const databaseUrl = process.env.DATABASE_URL;

/** Creates its own rows and removes them again; touches no other row. */
describe.skipIf(!databaseUrl)('invoices made at the same moment, against Postgres (L9-4)', () => {
  const AT_ONCE = 8;
  const unique = `invoice-numbers-${crypto.randomUUID()}`;
  const url = new URL(databaseUrl ?? 'postgresql://localhost/none');
  url.searchParams.set('connection_limit', String(AT_ONCE + 2));
  const prisma = new PrismaClient({ datasourceUrl: url.toString() });
  const storage = {
    uploadInvoicePdf: async ({ orderId, invoiceNumber }: { orderId: string; invoiceNumber: string }) => ({
      storageReference: `${orderId}/${invoiceNumber}.pdf`
    }),
    readInvoicePdf: async () => Buffer.from('')
  } as unknown as Parameters<typeof generateInvoiceForOrder>[2];
  const orderIds: string[] = [];
  let userId = '';

  beforeAll(async () => {
    userId = (await prisma.user.create({ data: { passwordHash: 'x', email: `${unique}@test.local` } })).id;
    for (let i = 0; i < AT_ONCE; i += 1) {
      const order = await prisma.order.create({
        data: {
          orderNumber: `${unique}-${i}`,
          userId,
          status: 'CONFIRMED',
          paymentMode: 'COD',
          shippingAddress: { fullName: 'A Customer', state: 'Telangana', pincode: '500001' },
          subtotal: 1000,
          total: 1000
        }
      });
      orderIds.push(order.id);
    }
  });

  afterAll(async () => {
    const ofOrders = { orderId: { in: orderIds } };
    await prisma.invoice.deleteMany({ where: ofOrders });
    await prisma.orderStatusHistory.deleteMany({ where: ofOrders });
    await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
    if (userId) await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
  });

  it('all get their invoice, and no number is skipped or used twice', async () => {
    // Two orders twice: a customer and the shop may open the same new invoice.
    const results = await Promise.allSettled(
      [...orderIds, ...orderIds.slice(0, 2)].map((orderId) => generateInvoiceForOrder(prisma, orderId, storage))
    );
    expect(results.map((result) => (result.status === 'fulfilled' ? result.value : String(result.reason)))).toEqual(
      Array.from({ length: AT_ONCE + 2 }, () => 'CURRENT')
    );

    const invoices = await prisma.invoice.findMany({ where: { orderId: { in: orderIds } } });
    expect(invoices).toHaveLength(AT_ONCE);
    for (const { orderId, invoiceNumber, pdfUrl, documentSnapshot } of invoices) {
      expect(pdfUrl).toBe(`${orderId}/${invoiceNumber}.pdf`);
      expect(JSON.stringify(documentSnapshot)).toContain(`"${invoiceNumber}"`);
    }
    const numbers = invoices.map(({ invoiceNumber }) => Number(invoiceNumber.split('-')[2])).sort((a, b) => a - b);
    expect(new Set(numbers).size).toBe(AT_ONCE);
    expect(numbers.at(-1)! - numbers[0]!).toBe(AT_ONCE - 1);
  }, 30_000);
});
