import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ShiprocketAdapter from './shiprocket.adapter';
import { CourierRefusalError } from '@common/shipping/courier-refusal';

describe('ShiprocketAdapter', () => {
  beforeEach(() => {
    // Suppress debug logging during tests
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('authenticates and caches token on first request', async () => {
    vi.stubEnv('SHIPROCKET_PICKUP_PINCODE', '110001');
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ token: 'sr-token-123' })
    }).mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        data: { available_courier_companies: [{ courier_company_id: 1, courier_name: 'Test', rate: 50 }] }
      })
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    await adapter.checkServiceability('560001');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [authUrl, authInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(authUrl).toContain('/auth/login');
    expect(authInit.method).toBe('POST');
    expect((authInit.headers as Record<string, string>)['Content-Type']).toBe('application/json');

    const [svcUrl, svcInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(svcUrl).toContain('/courier/serviceability/');
    expect((svcInit.headers as Record<string, string>).Authorization).toBe('Bearer sr-token-123');
  });

  it('creates shipment and assigns AWB', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'sr-token-123' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          order_id: 101,
          shipment_id: 202,
          status: 'NEW'
        })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          awb_assign_status: 1,
          response: {
            data: {
              awb_code: 'AWB123456',
              courier_name: 'TestCourier',
              label_url: 'https://label.example/123'
            }
          }
        })
      });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    const result = await adapter.createShipment({
      orderNumber: 'ORD-2026-00001',
      amountRupees: 499.5,
      destinationPincode: '560001',
      originPincode: '110001',
      totalWeightGrams: 1200,
      paymentMode: 'Prepaid',
      sellerGstTin: '29ABCDE1234F1Z5',
      hsnCode: '1001',
      customer: {
        fullName: 'Test User',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Bengaluru',
        state: 'Karnataka'
      }
    });

    expect(result.awbNumber).toBe('AWB123456');
    expect(result.trackingUrl).toContain('AWB123456');
    expect(result.shiprocketOrderId).toBe('101');
    expect(result.shiprocketShipmentId).toBe('202');
    expect(result.courierName).toBe('TestCourier');
    expect(result.labelUrl).toBe('https://label.example/123');
    const createBody = JSON.parse((fetchMock.mock.calls[1] as [string, RequestInit])[1].body as string);
    expect(createBody.payment_method).toBe('Prepaid');
    expect(createBody.pickup_location).toBe('Primary');
  });

  it('sends the Indian order date for a booking just after midnight IST (MTH2-5)', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-31T19:30:00.000Z') });
    try {
      const reply = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(reply({ token: 'sr-token-123' }))
        .mockResolvedValueOnce(reply({ order_id: 101, shipment_id: 202, status: 'NEW' }))
        .mockResolvedValueOnce(
          reply({ awb_assign_status: 1, response: { data: { awb_code: 'AWB778', courier_name: 'TestCourier' } } })
        );
      vi.stubGlobal('fetch', fetchMock);

      await new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' }).createShipment({
        orderNumber: 'ORD-2026-00004',
        amountRupees: 100,
        destinationPincode: '560001',
        originPincode: '110001',
        totalWeightGrams: 500,
        paymentMode: 'Prepaid',
        sellerGstTin: '29ABCDE1234F1Z5',
        hsnCode: '1001',
        customer: { fullName: 'Test User', phone: '9999999999', line1: 'Street 1', city: 'Bengaluru', state: 'Karnataka' }
      });

      const createBody = JSON.parse((fetchMock.mock.calls[1] as [string, RequestInit])[1].body as string);
      expect(createBody.order_date).toBe('2026-04-01');
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses default numeric HSN when order payload omits product HSN', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'sr-token-123' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ order_id: 101, shipment_id: 202, status: 'NEW' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          awb_assign_status: 1, response: { data: { awb_code: 'AWB777', courier_name: 'TestCourier' } }
        })
      });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    await adapter.createShipment({
      orderNumber: 'ORD-2026-00003',
      amountRupees: 100,
      destinationPincode: '560001',
      originPincode: '110001',
      totalWeightGrams: 500,
      paymentMode: 'Prepaid',
      sellerGstTin: '29ABCDE1234F1Z5',
      hsnCode: 'NA',
      items: [
        {
          name: 'test-product',
          sku: 'TEST-SKU',
          quantity: 1,
          unitPriceRupees: 100
        }
      ],
      customer: {
        fullName: 'Test User',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Bengaluru',
        state: 'Karnataka'
      }
    });

    const createBody = JSON.parse((fetchMock.mock.calls[1] as [string, RequestInit])[1].body as string);
    expect(createBody.order_items[0].hsn).toBe('2106');
  });

  it('uses configured pickup location nickname in create order payload', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'sr-token-123' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ order_id: 101, shipment_id: 202, status: 'NEW' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          awb_assign_status: 1, response: { data: { awb_code: 'AWB999', courier_name: 'TestCourier' } }
        })
      });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({
      email: 'test@example.com',
      password: 'secret',
      pickupLocation: 'Raghava Warehouse'
    });
    await adapter.createShipment({
      orderNumber: 'ORD-2026-00002',
      amountRupees: 100,
      destinationPincode: '560001',
      originPincode: '110001',
      totalWeightGrams: 500,
      paymentMode: 'Prepaid',
      sellerGstTin: '29ABCDE1234F1Z5',
      hsnCode: '1001',
      customer: {
        fullName: 'Test User',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Bengaluru',
        state: 'Karnataka'
      }
    });

    const createBody = JSON.parse((fetchMock.mock.calls[1] as [string, RequestInit])[1].body as string);
    expect(createBody.pickup_location).toBe('Raghava Warehouse');
  });

  it('sends payment_method COD in Shiprocket payload for COD orders', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'sr-token-123' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ order_id: 201, shipment_id: 301, status: 'NEW' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          awb_assign_status: 1,
          response: { data: { awb_code: 'AWB-COD-001', courier_name: 'CODCourier' } }
        })
      });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    await adapter.createShipment({
      orderNumber: 'ORD-2026-00002',
      amountRupees: 799,
      destinationPincode: '400001',
      originPincode: '110001',
      totalWeightGrams: 500,
      paymentMode: 'COD',
      sellerGstTin: '27ABCDE1234F1Z5',
      hsnCode: '6109',
      customer: {
        fullName: 'COD Customer',
        phone: '8888888888',
        line1: 'COD Street',
        city: 'Mumbai',
        state: 'Maharashtra'
      }
    });

    const createBody = JSON.parse((fetchMock.mock.calls[1] as [string, RequestInit])[1].body as string);
    expect(createBody.payment_method).toBe('COD');
    expect(createBody.cod_amount).toBe('799.00');
    expect(createBody.sub_total).toBe('799.00');
  });

  it('sends order breakdown fields and normalizes phone/email in create payload', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'sr-token-123' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ order_id: 301, shipment_id: 401, status: 'NEW' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          awb_assign_status: 1, response: { data: { awb_code: 'AWB-BREAKDOWN', courier_name: 'TestCourier' } }
        })
      });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    await adapter.createShipment({
      orderNumber: 'ORD-2026-00004',
      amountRupees: 550,
      subtotalRupees: 500,
      shippingChargeRupees: 50,
      discountRupees: 0,
      destinationPincode: '560001',
      originPincode: '110001',
      totalWeightGrams: 500,
      paymentMode: 'Prepaid',
      sellerGstTin: '29ABCDE1234F1Z5',
      hsnCode: '1001',
      items: [
        {
          name: 'Product',
          sku: 'SKU-1',
          quantity: 1,
          unitPriceRupees: 500
        }
      ],
      customer: {
        fullName: 'Test User',
        phone: '+91 9876543210',
        email: 'buyer@example.com',
        line1: 'Street 1',
        city: 'Bengaluru',
        state: 'Karnataka'
      }
    });

    const createBody = JSON.parse((fetchMock.mock.calls[1] as [string, RequestInit])[1].body as string);
    expect(createBody.sub_total).toBe('500.00');
    expect(createBody.shipping_charges).toBe('50.00');
    expect(createBody.billing_phone).toBe('9876543210');
    expect(createBody.billing_email).toBe('buyer@example.com');
    expect(createBody.cod_amount).toBeUndefined();
  });

  it('aligns sub_total with discounted line totals', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'sr-token-123' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ order_id: 401, shipment_id: 501, status: 'NEW' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          awb_assign_status: 1, response: { data: { awb_code: 'AWB-DISC', courier_name: 'TestCourier' } }
        })
      });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    await adapter.createShipment({
      orderNumber: 'ORD-2026-00005',
      amountRupees: 450,
      subtotalRupees: 999,
      shippingChargeRupees: 50,
      discountRupees: 100,
      destinationPincode: '560001',
      originPincode: '110001',
      totalWeightGrams: 500,
      paymentMode: 'Prepaid',
      sellerGstTin: '29ABCDE1234F1Z5',
      hsnCode: '1001',
      items: [
        {
          name: 'Discounted item',
          sku: 'SKU-DISC',
          quantity: 2,
          unitPriceRupees: 200
        }
      ],
      customer: {
        fullName: 'Test User',
        phone: '9876543210',
        email: 'buyer@example.com',
        line1: 'Street 1',
        city: 'Bengaluru',
        state: 'Karnataka'
      }
    });

    const createBody = JSON.parse((fetchMock.mock.calls[1] as [string, RequestInit])[1].body as string);
    expect(createBody.sub_total).toBe('400.00');
    expect(createBody.order_items[0].selling_price).toBe('200.00');
  });

  it('tracks shipment and maps activities', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'sr-token-123' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          tracking_data: {
            shipment_status: 6,
            shipment_track_activities: [
              { date: '2026-04-25T10:00:00Z', status: 'Delivered', activity: 'Delivered to customer', location: 'Bengaluru' }
            ]
          }
        })
      });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    const result = await adapter.trackShipment('AWB123');

    expect(result.status).toBe('Delivered');
    expect(result.events).toHaveLength(1);
    expect(result.events[0]?.status).toBe('Delivered');
    expect(result.events[0]?.location).toBe('Bengaluru');
  });

  it('names a scan with words, and with the courier code only when there are none', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ token: 't' }) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          tracking_data: {
            current_status: 'In Transit',
            shipment_track_activities: [
              { date: '2026-04-25 10:00:00', status: 'X-DDD3FD', 'sr-status-label': 'IN TRANSIT', activity: 'Received at facility', location: 'Hub' },
              { date: '2026-04-25 09:00:00', status: 'X-PPOM', 'sr-status-label': 'NA', activity: 'Shipment picked up', location: 'Hub' },
              { date: '2026-04-25 08:00:00', status: 'X-UCI', location: 'Hub' }
            ]
          }
        })
      });
    vi.stubGlobal('fetch', fetchMock);
    const { events } = await new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' }).trackShipment('AWB123');
    expect(events.map((event) => [event.status, event.description])).toEqual([
      ['IN TRANSIT', 'Received at facility'],
      ['Shipment picked up', 'Shipment picked up'],
      ['X-UCI', 'X-UCI']
    ]);
  });

  describe('a booking that did not succeed', () => {
    const ok = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    const failed = (status: number, message: string) => ({ ok: false, status, text: async () => JSON.stringify({ message }) });
    const created = ok({ order_id: 1, shipment_id: 2, status: 'NEW' });
    const assignError = (text: string) => ok({ awb_assign_status: 0, response: { data: { awb_assign_error: text } } });

    it.each<[string, unknown[], boolean]>([
      ['the wallet is empty', [created, assignError('Insufficient wallet balance')], true],
      ['the order was turned down', [failed(422, 'Pincode is not serviceable')], true],
      ['the courier says to try again', [created, assignError('Courier is busy, please try again later')], false],
      ['the server failed', [created, failed(500, 'Oops')], false],
      ['too many requests were sent', [failed(429, 'Slow down')], false],
      ['the answer cannot be read', [created, ok({ foo: 1 })], false],
      ['no answer came', [created, new Error('socket hang up')], false]
    ])('is a refusal only when the courier said no: %s', async (_label, answers, refused) => {
      const fetchMock = vi.fn().mockResolvedValueOnce(ok({ token: 't' }));
      for (const answer of answers) {
        if (answer instanceof Error) fetchMock.mockRejectedValueOnce(answer);
        else fetchMock.mockResolvedValueOnce(answer);
      }
      vi.stubGlobal('fetch', fetchMock);
      const booking = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' }).createShipment({
        orderNumber: 'ORD-1',
        amountRupees: 500,
        destinationPincode: '560001',
        originPincode: '110001',
        totalWeightGrams: 500,
        paymentMode: 'Prepaid',
        sellerGstTin: 'NA',
        hsnCode: '1001',
        customer: { fullName: 'Test User', phone: '9999999999', line1: 'Street 1', city: 'Bengaluru', state: 'Karnataka' }
      });
      const error = await booking.then(() => null, (reason: unknown) => reason);
      expect(error).toMatchObject({ statusCode: 422 });
      expect(error instanceof CourierRefusalError).toBe(refused);
    });
  });

  it('maps the "AWB has been cancelled" track error to a CANCELLED status', async () => {
    // Shiprocket has NO trackable status for a cancelled AWB — the track endpoint
    // fails with HTTP 500 "Ohh! This AWB has been cancelled." That error IS the
    // status. It must surface as CANCELLED, not throw, or dashboard cancellations
    // are never detected by the poll/sync pipeline.
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'sr-token-123' })
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        text: async () => JSON.stringify({ message: 'Ohh! This AWB has been cancelled.' })
      });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    const result = await adapter.trackShipment('AWB123');

    expect(result.status).toBe('CANCELLED');
    expect(result.events[0]?.status).toBe('CANCELLED');
  });

  it('still throws for non-cancellation track errors', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'sr-token-123' })
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        text: async () => JSON.stringify({ message: 'Internal server error' })
      });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    await expect(adapter.trackShipment('AWB123')).rejects.toThrow(/Shiprocket rejected/);
  });

  it('treats cancelling an already-cancelled order as success (idempotent cancel)', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'sr-token-123' })
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        text: async () => JSON.stringify({ message: 'Ohh! This AWB has been cancelled.' })
      });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    const result = await adapter.cancelShipment('123456');

    expect(result.cancelled).toBe(true);
    expect(result.providerPayload).toMatchObject({ alreadyCancelled: true });
  });

  it.each(['Order is already canceled', 'This order has already been cancelled'])(
    'treats "%s" as an idempotent cancel success',
    async (message) => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ token: 'sr-token-123' }) })
        .mockResolvedValueOnce({ ok: false, status: 400, text: async () => JSON.stringify({ message }) });
      vi.stubGlobal('fetch', fetchMock);

      const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
      await expect(adapter.cancelShipment('123456')).resolves.toMatchObject({ cancelled: true });
    }
  );

  it('does NOT treat a cancel rejection that merely mentions "cancel" as success (be-rel-06)', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ token: 'sr-token-123' }) })
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ message: 'Invalid order id to cancel' })
      });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    await expect(adapter.cancelShipment('AWB123')).rejects.toThrow();
  });

  it('checks serviceability and returns true when couriers exist', async () => {
    vi.stubEnv('SHIPROCKET_PICKUP_PINCODE', '110001');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'sr-token-123' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          data: { available_courier_companies: [{ courier_company_id: 1, courier_name: 'Test', rate: 50 }] }
        })
      });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    const result = await adapter.checkServiceability('560001');

    expect(result.serviceable).toBe(true);
    expect(result.pincode).toBe('560001');
  });

  it('uses originPincode override instead of env for serviceability', async () => {
    vi.stubEnv('SHIPROCKET_PICKUP_PINCODE', '110001');
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ token: 'sr-token-123' })
    }).mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        data: { available_courier_companies: [{ courier_company_id: 1, courier_name: 'Test', rate: 50 }] }
      })
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    await adapter.checkServiceability('560001', '500001');

    const [svcUrl] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(svcUrl).toContain('pickup_postcode=500001');
  });

  it('calculates delivery rate from cheapest courier', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'sr-token-123' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          data: {
            available_courier_companies: [
              { courier_company_id: 1, courier_name: 'Fast', rate: 100, estimated_delivery_days: 2 },
              { courier_company_id: 2, courier_name: 'Cheap', rate: 50, estimated_delivery_days: 4 }
            ]
          }
        })
      });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    const result = await adapter.calculateDeliveryRate({
      destinationPincode: '560001',
      originPincode: '110001',
      totalWeightGrams: 1500
    });

    expect(result.shippingChargePaise).toBe(5000);
    expect(result.estimatedDays).toBe(4);
    expect(result.courierName).toBe('Cheap');
    expect(result.availableCouriers).toHaveLength(2);
  });

  it('filters out zero and null rate couriers before picking cheapest', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'sr-token-123' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          data: {
            available_courier_companies: [
              { courier_company_id: 1, courier_name: 'ZeroRate', rate: 0, estimated_delivery_days: 1 },
              { courier_company_id: 2, courier_name: 'NullRate', rate: null, estimated_delivery_days: 1 },
              { courier_company_id: 3, courier_name: 'ValidCourier', rate: 130, estimated_delivery_days: 3 }
            ]
          }
        })
      });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    const result = await adapter.calculateDeliveryRate({
      destinationPincode: '560001',
      originPincode: '110001',
      totalWeightGrams: 500
    });

    // Must pick ValidCourier (₹130), not ZeroRate or NullRate
    expect(result.shippingChargePaise).toBe(13000);
    expect(result.courierName).toBe('ValidCourier');
    expect(result.availableCouriers).toHaveLength(1); // Only valid courier
  });

  it('throws PINCODE_NOT_SERVICEABLE when all couriers have zero/null rates', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'sr-token-123' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          data: {
            available_courier_companies: [
              { courier_company_id: 1, courier_name: 'ZeroOnly', rate: 0, estimated_delivery_days: 1 },
              { courier_company_id: 2, courier_name: 'NullOnly', rate: null, estimated_delivery_days: 1 }
            ]
          }
        })
      });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    await expect(
      adapter.calculateDeliveryRate({
        destinationPincode: '999999',
        originPincode: '110001',
        totalWeightGrams: 500
      })
    ).rejects.toMatchObject({ code: 'PINCODE_NOT_SERVICEABLE' });
  });

  it('schedules pickup successfully (nested `response` shape)', async () => {
    // Shiprocket's real /courier/generate/pickup response nests the date/token
    // under `response` and reports success via top-level `pickup_status`.
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'sr-token-123' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          pickup_status: 1,
          response: {
            pickup_scheduled_date: '2026-05-06 11:59:17',
            pickup_token_number: 'Reafdc4536063',
            status: 1
          }
        })
      });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    const result = await adapter.schedulePickup('SHIP202');

    expect(result.scheduled).toBe(true);
    // IST "YYYY-MM-DD HH:MM:SS" is normalized to a UTC ISO timestamp.
    expect(result.pickupScheduledDate).toBe('2026-05-06T06:29:17.000Z');
    expect(result.pickupTokenNumber).toBe('Reafdc4536063');
    expect(result.alreadyScheduled).toBeUndefined();
  });

  it('schedules pickup successfully (legacy top-level shape)', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'sr-token-123' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          status: 1,
          pickup_scheduled_date: '2026-05-06 09:00:00',
          pickup_token_number: 'PKP123'
        })
      });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    const result = await adapter.schedulePickup('SHIP202');

    expect(result.scheduled).toBe(true);
    expect(result.pickupScheduledDate).toBe('2026-05-06T03:30:00.000Z');
    expect(result.pickupTokenNumber).toBe('PKP123');
    expect(result.alreadyScheduled).toBeUndefined();
  });

  it('treats "Already in Pickup Queue" (HTTP 400) as a successful, already-scheduled pickup', async () => {
    // When a warehouse pickup is already arranged, Shiprocket rejects further
    // pickup requests for the same shipment/warehouse. The shipment is covered,
    // so the operator must not see a failure when scheduling later same-day orders.
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'sr-token-123' })
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ message: 'Already in Pickup Queue.' })
      });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    const result = await adapter.schedulePickup('SHIP202');

    expect(result.scheduled).toBe(true);
    expect(result.alreadyScheduled).toBe(true);
  });

  it('treats an existing pickup reported with HTTP 200 + message as already-scheduled', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'sr-token-123' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ status: 0, message: 'Pickup already scheduled' })
      });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    const result = await adapter.schedulePickup('SHIP202');

    expect(result.scheduled).toBe(true);
    expect(result.alreadyScheduled).toBe(true);
  });

  it('still surfaces a genuine pickup failure', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'sr-token-123' })
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 422,
        text: async () => JSON.stringify({ message: 'Invalid shipment id' })
      });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    await expect(adapter.schedulePickup('SHIP202')).rejects.toMatchObject({ statusCode: 422 });
  });

  it('generates label and returns URL', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'sr-token-123' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          label_url: 'https://label.example/abc.pdf'
        })
      });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    const result = await adapter.generateLabel('SHIP202');

    expect(result.labelUrl).toBe('https://label.example/abc.pdf');
  });

  it('refreshes token on 401 and retries', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'old-token' })
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        text: async () => 'Unauthorized'
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ token: 'new-token' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          data: { available_courier_companies: [{ courier_company_id: 1, courier_name: 'Test', rate: 50 }] }
        })
      });
    vi.stubGlobal('fetch', fetchMock);

    vi.stubEnv('SHIPROCKET_PICKUP_PINCODE', '110001');
    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    await adapter.checkServiceability('560001');

    // First call: auth, second: serviceability (401), third: re-auth, fourth: retry serviceability
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('throws when Shiprocket returns invalid JSON on success response', async () => {
    vi.stubEnv('SHIPROCKET_PICKUP_PINCODE', '110001');
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ token: 'sr-token-123' })
    }).mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => 'not-json'
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
    await expect(adapter.checkServiceability('560001')).rejects.toMatchObject({
      statusCode: 422,
      message: 'Shiprocket returned invalid JSON'
    });
  });

  describe('in-flight booking recovery', () => {
    const authResponse = {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ token: 'sr-token-123' })
    };
    const jsonResponse = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    const bookingInput = {
      orderNumber: 'ORD-2026-00042',
      amountRupees: 499.5,
      destinationPincode: '560001',
      originPincode: '110001',
      totalWeightGrams: 1200,
      paymentMode: 'Prepaid' as const,
      sellerGstTin: '29ABCDE1234F1Z5',
      hsnCode: '1001',
      customer: {
        fullName: 'Test User',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Bengaluru',
        state: 'Karnataka'
      }
    };

    it('finds a live booking by exact channel order id and returns its AWB', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(authResponse)
        .mockResolvedValueOnce(jsonResponse({
          data: [
            // Fuzzy search hit for a different order — must be ignored.
            { id: 1, channel_order_id: 'ORD-2026-000421', status: 'NEW', shipments: [{ id: 9, awb: 'OTHER' }] },
            { id: 101, channel_order_id: 'ORD-2026-00042', status: 'READY TO SHIP', shipments: [{ id: 202, awb: 'AWB777', courier: 'Bluedart' }] }
          ]
        }));
      vi.stubGlobal('fetch', fetchMock);

      const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
      const result = await adapter.findShipmentByReference('ORD-2026-00042');

      expect(result).toMatchObject({
        state: 'found',
        awbNumber: 'AWB777',
        shiprocketOrderId: '101',
        shiprocketShipmentId: '202',
        courierName: 'Bluedart',
        trackingUrl: 'https://shiprocket.co/tracking/AWB777'
      });
      const [lookupUrl] = fetchMock.mock.calls[1] as [string, RequestInit];
      expect(lookupUrl).toContain('/orders?search=ORD-2026-00042');
    });

    it('reports a Shiprocket order without an AWB as found with no awbNumber', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(authResponse)
        .mockResolvedValueOnce(jsonResponse({
          data: [{ id: 101, channel_order_id: 'ORD-2026-00042', status: 'NEW', shipments: [{ id: 202, awb: '' }] }]
        }));
      vi.stubGlobal('fetch', fetchMock);

      const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
      const result = await adapter.findShipmentByReference('ORD-2026-00042');

      expect(result.state).toBe('found');
      expect(result).toMatchObject({ shiprocketOrderId: '101', shiprocketShipmentId: '202' });
      expect('awbNumber' in result).toBe(false);
    });

    it('returns not_found when no exact match exists and cancelled when only cancelled matches exist', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(authResponse)
        .mockResolvedValueOnce(jsonResponse({ data: [] }))
        .mockResolvedValueOnce(jsonResponse({
          data: [{ id: 55, channel_order_id: 'ORD-2026-00042', status: 'CANCELED', shipments: [] }]
        }));
      vi.stubGlobal('fetch', fetchMock);

      const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
      await expect(adapter.findShipmentByReference('ORD-2026-00042')).resolves.toMatchObject({ state: 'not_found' });
      await expect(adapter.findShipmentByReference('ORD-2026-00042')).resolves.toMatchObject({
        state: 'cancelled',
        shiprocketOrderId: '55'
      });
    });

    it('throws on an unexpected lookup response instead of reporting not_found', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(authResponse)
        .mockResolvedValueOnce(jsonResponse({ message: 'Something odd' }));
      vi.stubGlobal('fetch', fetchMock);

      const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
      await expect(adapter.findShipmentByReference('ORD-2026-00042')).rejects.toMatchObject({ statusCode: 422 });
    });

    it('resumes at AWB assignment for an existing Shiprocket order instead of creating a second one', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(authResponse)
        .mockResolvedValueOnce(jsonResponse({
          awb_assign_status: 1,
          response: { data: { awb_code: 'AWB-RESUMED', courier_name: 'Delhivery Surface' } }
        }))
        // serviceability lookup for estimated days (non-critical)
        .mockResolvedValueOnce(jsonResponse({ data: { available_courier_companies: [] } }));
      vi.stubGlobal('fetch', fetchMock);

      const adapter = new ShiprocketAdapter({ email: 'test@example.com', password: 'secret' });
      const result = await adapter.createShipment({
        ...bookingInput,
        existingProviderOrder: { shiprocketOrderId: '101', shiprocketShipmentId: '202' }
      });

      expect(result).toMatchObject({ awbNumber: 'AWB-RESUMED', shiprocketOrderId: '101', shiprocketShipmentId: '202' });
      const urls = fetchMock.mock.calls.map((call) => String(call[0]));
      expect(urls.some((url) => url.includes('/orders/create/adhoc'))).toBe(false);
      const assignCall = fetchMock.mock.calls.find((call) => String(call[0]).includes('/courier/assign/awb'));
      expect(JSON.parse((assignCall?.[1] as RequestInit).body as string)).toMatchObject({ shipment_id: [202] });
    });
  });

  // A parcel booked in the Shiprocket dashboard is only known to us by its AWB, but label
  // generation and pickup scheduling are keyed by Shiprocket's own shipment id. The
  // orders search matches the channel order id and does not reliably match an AWB, so the
  // AWB-native tracking endpoint is tried first.
  describe('findShipmentByAwb', () => {
    it("reads the shipment id from the AWB tracking endpoint", async () => {
      const calls: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          calls.push(String(url));
          if (String(url).includes('/auth/login')) {
            return { ok: true, status: 200, text: async () => JSON.stringify({ token: 't' }) };
          }
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                tracking_data: {
                  shipment_track: [{ id: 555, shipment_id: 777, order_id: 999 }]
                }
              })
          };
        })
      );
      const adapter = new ShiprocketAdapter({ email: 'a@b.c', password: 'pw' });

      const result = await adapter.findShipmentByAwb('7D137089279');

      expect(result.state).toBe('found');
      expect(result).toMatchObject({
        shiprocketShipmentId: '777',
        shiprocketOrderId: '999'
      });
      expect(calls.some((u) => u.includes('/courier/track/awb/7D137089279'))).toBe(true);
    });

    it('falls back to the orders search when tracking yields no shipment id', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          const u = String(url);
          if (u.includes('/auth/login')) {
            return { ok: true, status: 200, text: async () => JSON.stringify({ token: 't' }) };
          }
          if (u.includes('/courier/track/awb/')) {
            return { ok: true, status: 200, text: async () => JSON.stringify({ tracking_data: {} }) };
          }
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                data: [{ id: 42, shipments: [{ id: 84, awb: '7D137089279' }] }]
              })
          };
        })
      );
      const adapter = new ShiprocketAdapter({ email: 'a@b.c', password: 'pw' });

      const result = await adapter.findShipmentByAwb('7D137089279');

      expect(result).toMatchObject({ shiprocketShipmentId: '84', shiprocketOrderId: '42' });
    });

    it('reports not_found when neither lookup knows the AWB', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          const u = String(url);
          if (u.includes('/auth/login')) {
            return { ok: true, status: 200, text: async () => JSON.stringify({ token: 't' }) };
          }
          if (u.includes('/courier/track/awb/')) {
            return { ok: true, status: 200, text: async () => JSON.stringify({ tracking_data: {} }) };
          }
          return { ok: true, status: 200, text: async () => JSON.stringify({ data: [] }) };
        })
      );
      const adapter = new ShiprocketAdapter({ email: 'a@b.c', password: 'pw' });

      expect((await adapter.findShipmentByAwb('NOPE')).state).toBe('not_found');
    });
  });

});

/** Routes requests by path fragment; the first match answers. */
function stubShiprocket(routes: Array<[string, (url: string) => { status?: number; body?: unknown }]>) {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const url = String(input);
      if (url.includes('/auth/login')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ token: 't' }) };
      }
      calls.push(url);
      const route = routes.find(([fragment]) => url.includes(fragment));
      if (!route) throw new Error(`Unexpected request ${url}`);
      const { status = 200, body } = route[1](url);
      return { ok: status < 400, status, text: async () => (body === undefined ? '' : JSON.stringify(body)) };
    })
  );
  return { calls, adapter: new ShiprocketAdapter({ email: 'a@b.c', password: 'pw' }) };
}

describe('ShiprocketAdapter cancelShipment outcome', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    'Order cannot be cancelled',
    'Cancellation not allowed for shipped orders',
    'Unable to cancel order',
    'Cancel request failed'
  ])('reads "%s" (HTTP 200) as a refusal', async (message) => {
    const { adapter } = stubShiprocket([['/orders/cancel', () => ({ body: { message } })]]);
    await expect(adapter.cancelShipment('123456')).rejects.toThrow('refused to cancel');
  });

  it('accepts a plain confirmation', async () => {
    const { adapter, calls } = stubShiprocket([
      ['/orders/cancel', () => ({ body: { message: 'Order cancelled successfully.' } })]
    ]);
    await expect(adapter.cancelShipment('123456')).resolves.toMatchObject({ cancelled: true });
    expect(calls).toHaveLength(1);
  });

  it('checks the order after the documented empty 204 answer', async () => {
    const { adapter } = stubShiprocket([
      ['/orders/cancel', () => ({ status: 204 })],
      ['/orders/show/123456', () => ({ body: { data: { status: 'CANCELED' } } })]
    ]);
    await expect(adapter.cancelShipment('123456')).resolves.toMatchObject({ cancelled: true });
  });

  it('does not report success while the order is still active', async () => {
    vi.useFakeTimers();
    const { adapter } = stubShiprocket([
      ['/orders/cancel', () => ({ body: { message: 'Cancellation is in progress. Please wait for some time.' } })],
      ['/orders/show/123456', () => ({ body: { data: { status: 'CANCELLATION REQUESTED' } } })]
    ]);
    const outcome = expect(adapter.cancelShipment('123456')).rejects.toThrow('still shows it as active');
    await vi.runAllTimersAsync();
    await outcome;
  });
});

describe('ShiprocketAdapter booking lookup', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const others = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ id: i, channel_order_id: `ORD-1${i}`, status: 'NEW' }));

  it('finds a booking that is not on the first page', async () => {
    const { adapter } = stubShiprocket([
      [
        'page=2',
        () => ({
          body: {
            data: [{ id: 7, channel_order_id: 'ORD-1', status: 'PICKUP SCHEDULED', shipments: [{ id: 8, awb: 'A1' }] }],
            meta: { pagination: { total_pages: 2 } }
          }
        })
      ],
      ['/orders?search=', () => ({ body: { data: others(50), meta: { pagination: { total_pages: 2 } } } })]
    ]);
    await expect(adapter.findShipmentByReference('ORD-1')).resolves.toMatchObject({ state: 'found', awbNumber: 'A1' });
  });

  it('throws, never "not found", when the result set is too large to read', async () => {
    const { adapter } = stubShiprocket([['/orders?search=', () => ({ body: { data: others(50) } })]]);
    await expect(adapter.findShipmentByReference('ORD-1')).rejects.toThrow('too many orders');
  });

  it('takes the shipment that has an AWB, wherever it is listed', async () => {
    const { adapter } = stubShiprocket([
      [
        '/orders?search=',
        () => ({
          body: {
            data: [
              {
                id: 7,
                channel_order_id: 'ORD-1',
                status: 'READY TO SHIP',
                shipments: [
                  { id: 1, awb: 'DEAD', status: 'Canceled' },
                  { id: 2, awb: '' },
                  { id: 3, awb: 'LIVE' }
                ]
              }
            ]
          }
        })
      ]
    ]);
    await expect(adapter.findShipmentByReference('ORD-1')).resolves.toMatchObject({
      awbNumber: 'LIVE',
      shiprocketShipmentId: '3'
    });
  });

  it('gives no answer while a cancellation is only requested', async () => {
    const { adapter } = stubShiprocket([
      [
        '/orders?search=',
        () => ({ body: { data: [{ id: 7, channel_order_id: 'ORD-1', status: 'CANCELLATION REQUESTED' }] } })
      ]
    ]);
    await expect(adapter.findShipmentByReference('ORD-1')).rejects.toThrow('cancellation pending');
  });

  it('never returns our own reference as the Shiprocket order id', async () => {
    const { adapter } = stubShiprocket([
      [
        '/courier/track/awb/',
        () => ({ body: { tracking_data: { shipment_track: [{ shipment_id: 5, channel_order_id: 'ORD-1' }] } } })
      ],
      ['/orders?search=', () => ({ body: { data: [] } })]
    ]);
    const result = await adapter.findShipmentByAwb('A1');
    expect(result).toMatchObject({ state: 'found', shiprocketShipmentId: '5' });
    expect(result).not.toHaveProperty('shiprocketOrderId');
  });

  it('reports an AWB the courier already cancelled as cancelled', async () => {
    const { adapter } = stubShiprocket([
      ['/courier/track/awb/', () => ({ status: 500, body: { message: 'Ohh! This AWB has been cancelled.' } })]
    ]);
    await expect(adapter.findShipmentByAwb('A1')).resolves.toMatchObject({ state: 'cancelled' });
  });

  it('asks serviceability for the real weight and payment mode', async () => {
    const { adapter, calls } = stubShiprocket([['/courier/serviceability/', () => ({ body: { data: {} } })]]);
    await adapter.checkServiceability('500001', '560001', { paymentMode: 'COD', totalWeightGrams: 2500 });
    expect(calls[0]).toContain('cod=1');
    expect(calls[0]).toContain('weight=2.5');
  });
});
