import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { createOrderSchema, prepareCheckoutSchema } from './orders.schemas';

describe.each([
  ['POST /orders', createOrderSchema],
  ['POST /payments/prepare-checkout', prepareCheckoutSchema]
])('%s: the phone of a new delivery address', (_label, schema) => {
  const submit = async (phone: string) => {
    const app = Fastify();
    app.post('/', { schema: { body: schema.body } }, async () => ({ ok: true }));
    const response = await app.inject({
      method: 'POST',
      url: '/',
      payload: {
        shippingAddress: {
          fullName: 'Asha Rao',
          phone,
          line1: 'Street 1',
          city: 'Hyderabad',
          state: 'Telangana',
          pincode: '500001'
        }
      }
    });
    await app.close();
    return response.statusCode;
  };

  it.each(['9876543210', '+91 98765 43210', '098765-43210', '(+91) 9876543210'])('accepts %s', async (phone) => {
    expect(await submit(phone)).toBe(200);
  });

  it.each(['', 'abcdefghij', '98765 4321', '+91 98765'])('refuses "%s": fewer than 10 digits', async (phone) => {
    expect(await submit(phone)).toBe(400);
  });
});
