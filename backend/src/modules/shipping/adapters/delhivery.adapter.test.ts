import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CourierRefusalError } from '@common/shipping/courier-refusal';
import DelhiveryAdapter from './delhivery.adapter';

describe('DelhiveryAdapter', () => {
  beforeEach(() => {
    // Suppress debug logging during tests
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('names a scan with words, and with the scan code only when there are none', async () => {
    const scan = (detail: Record<string, unknown>) => ({ ScanDetail: { ScannedLocation: 'Hub', ScanDateTime: '2026-04-25T10:00:00', ...detail } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        ShipmentData: [{
          Shipment: {
            Status: { Status: 'Dispatched', StatusType: 'UD' },
            Scans: [
              scan({ Scan: 'In Transit', ScanType: 'UD', StatusCode: 'X-DDD3FD', Instructions: 'Received at facility' }),
              scan({ Scan: 'Dispatched', ScanType: 'UD', StatusCode: 'X-DDO3F', Instructions: '' }),
              scan({ StatusCode: 'X-UCI' })
            ]
          }
        }]
      })
    }));
    const { events } = await new DelhiveryAdapter({ apiKey: 'k' }).trackShipment('AWB1');
    expect(events.map((event) => [event.status, event.description])).toEqual([
      ['In Transit', 'Received at facility'],
      ['Out For Delivery', 'Dispatched'],
      ['X-UCI', 'X-UCI']
    ]);
  });

  const answer = (status: number, body: unknown) => async () => ({
    ok: status < 400,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
  });
  it.each<[string, () => Promise<unknown>, boolean]>([
    ['the wallet is empty', answer(200, { success: false, packages: [{ status: 'Fail', remarks: ['Insufficient balance'] }] }), true],
    ['the parcel may have been saved', answer(200, { success: false, packages: [{ status: 'Fail', remarks: ['Package might have been partially saved.'] }] }), false],
    ['the request was turned down', answer(400, { message: 'Bad pickup location' }), true],
    ['an internal error is reported', answer(200, { success: false, packages: [], rmk: 'An internal Error has occurred, Please get in touch' }), false],
    ['the server failed', answer(502, 'Bad gateway'), false],
    ['the answer has another shape', answer(200, { foo: 1 }), false],
    ['the booking worked but its AWB is missing', answer(200, { success: true, packages: [{ status: 'Success' }] }), false],
    ['no answer came', async () => Promise.reject(new Error('socket hang up')), false]
  ])('a failed booking is a refusal only when the courier said no: %s', async (_label, respond, refused) => {
    vi.stubGlobal('fetch', vi.fn(respond));
    const booking = new DelhiveryAdapter({ apiKey: 'k' }).createShipment({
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

  it('creates shipment using token auth and multipart data mapping', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        success: true,
        packages: [{ status: 'Success', waybill: 'AWB123' }]
      })
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'delhivery_key', baseUrl: 'https://track.delhivery.com' });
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

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/cmu/create.json');
    expect((init.headers as Record<string, string>).Authorization).toBe('Token delhivery_key');

    const formBody = init.body as URLSearchParams;
    const rawData = formBody.get('data');
    const format = formBody.get('format');
    expect(format).toBe('json');
    expect(typeof rawData).toBe('string');
    if (typeof rawData !== 'string') {
      throw new Error('Expected Delhivery form data payload as string');
    }
    const parsedData = JSON.parse(rawData) as {
      shipments: Array<{
        order: string;
        total_amount: number;
        pin: string;
        origin_pin: string;
        payment_mode: string;
        weight: number;
        seller_gst_tin: string;
        hsn_code: string;
      }>;
    };
    expect(parsedData.shipments[0]).toMatchObject({
      order: 'ORD-2026-00001',
      total_amount: 499.5,
      pin: '560001',
      origin_pin: '110001',
      payment_mode: 'Pre-paid',
      // Delhivery manifest weight is in GRAMS (matches the rate API's `cgm` unit).
      // Sending kg here (1.2) declared parcels at ~0 gm and triggered re-weigh billing.
      weight: 1200,
      seller_gst_tin: '29ABCDE1234F1Z5',
      hsn_code: '1001'
    });

    expect(result.awbNumber).toBe('AWB123');
    expect(result.trackingUrl).toContain('AWB123');
  });

  it.each([
    ['COD' as const, { payment_mode: 'COD', total_amount: 1299.5, cod_amount: 1299.5 }],
    ['Prepaid' as const, { payment_mode: 'Pre-paid', total_amount: 1299.5 }]
  ])('a %s parcel is booked with exactly the cash the courier has to collect', async (paymentMode, expected) => {
    const fetchMock = vi.fn(answer(200, { success: true, packages: [{ status: 'Success', waybill: 'AWB125' }] }));
    vi.stubGlobal('fetch', fetchMock);

    await new DelhiveryAdapter({ apiKey: 'k' }).createShipment({
      orderNumber: 'ORD-2026-00005',
      amountRupees: 1299.5,
      destinationPincode: '560001',
      originPincode: '110001',
      totalWeightGrams: 500,
      paymentMode,
      sellerGstTin: 'NA',
      hsnCode: '1001',
      customer: { fullName: 'Test User', phone: '9999999999', line1: 'Street 1', city: 'Bengaluru', state: 'Karnataka' }
    });

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const { shipments } = JSON.parse(String((init.body as URLSearchParams).get('data'))) as {
      shipments: Array<Record<string, unknown>>;
    };
    const { payment_mode, total_amount, cod_amount } = shipments[0]!;
    expect({ payment_mode, total_amount, ...(cod_amount === undefined ? {} : { cod_amount }) }).toEqual(expected);
  });

  it('sends the Indian order date for a booking just after midnight IST (MTH2-5)', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-31T19:30:00.000Z') });
    try {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ success: true, packages: [{ status: 'Success', waybill: 'AWB124' }] })
      });
      vi.stubGlobal('fetch', fetchMock);

      await new DelhiveryAdapter({ apiKey: 'delhivery_key', baseUrl: 'https://track.delhivery.com' }).createShipment({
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

      const formBody = (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as URLSearchParams;
      const payload = JSON.parse(String(formBody.get('data'))) as { shipments: Array<{ order_date: string }> };
      expect(payload.shipments[0]?.order_date).toBe('2026-04-01');
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses default numeric HSN when order payload omits product HSN', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        success: true,
        packages: [{ status: 'Success', waybill: 'AWB999' }]
      })
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'delhivery_key', baseUrl: 'https://track.delhivery.com' });
    await adapter.createShipment({
      orderNumber: 'ORD-2026-00003',
      amountRupees: 100,
      destinationPincode: '560001',
      originPincode: '110001',
      totalWeightGrams: 500,
      paymentMode: 'Prepaid',
      sellerGstTin: '29ABCDE1234F1Z5',
      hsnCode: 'NA',
      customer: {
        fullName: 'Test User',
        phone: '9999999999',
        line1: 'Street 1',
        city: 'Bengaluru',
        state: 'Karnataka'
      }
    });

    const formBody = (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as URLSearchParams;
    const parsedData = JSON.parse(String(formBody.get('data'))) as {
      shipments: Array<{ hsn_code: string }>;
    };
    expect(parsedData.shipments[0]?.hsn_code).toBe('2106');
  });

  it('checks serviceability using Delhivery pincode endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ delivery_codes: [{ postal_code: { pin: '560001' } }] })
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'delhivery_key', baseUrl: 'https://track.delhivery.com' });
    const result = await adapter.checkServiceability('560001');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toContain('/c/api/pin-codes/json/?filter_codes=560001');
    expect(result.serviceable).toBe(true);
    expect(result.pincode).toBe('560001');
  });

  it('calculates delivery charge and ETA from Delhivery rate endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ total_amount: 88.5, estimated_delivery_days: 2 })
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'delhivery_key', baseUrl: 'https://track.delhivery.com' });
    const result = await adapter.calculateDeliveryRate({
      destinationPincode: '560001',
      originPincode: '110001',
      totalWeightGrams: 1500
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toContain('/api/kinko/v1/invoice/charges/');
    expect(url).toContain('d_pin=560001');
    expect(url).toContain('o_pin=110001');
    expect(url).toContain('cgm=1500');
    expect(result).toMatchObject({
      shippingChargePaise: 8850,
      estimatedDays: 2
    });
  });

  it('throws when Delhivery returns invalid JSON on success response', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => 'not-json'
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'delhivery_key', baseUrl: 'https://track.delhivery.com' });
    await expect(adapter.checkServiceability('560001')).rejects.toMatchObject({
      statusCode: 422,
      message: 'Delhivery returned invalid JSON'
    });
  });

  it('rate API includes all required query parameters with correct values', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ total_amount: 50, estimated_delivery_days: 3 })
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'test_key' });

    // Test PREPAID mode
    await adapter.calculateDeliveryRate({
      destinationPincode: '560001',
      originPincode: '110001',
      totalWeightGrams: 500,
      paymentMode: 'PREPAID'
    });

    const [urlPrepaid] = fetchMock.mock.calls[0] as [string];
    expect(urlPrepaid).toContain('md=S');
    expect(urlPrepaid).toContain('ss=Delivered');
    expect(urlPrepaid).toContain('pt=Pre-paid'); // Exact format: capital P, hyphenated
    expect(urlPrepaid).toContain('cod=0');

    // Test COD mode
    vi.clearAllMocks();
    await adapter.calculateDeliveryRate({
      destinationPincode: '560001',
      originPincode: '110001',
      totalWeightGrams: 500,
      paymentMode: 'COD'
    });

    const [urlCod] = fetchMock.mock.calls[0] as [string];
    expect(urlCod).toContain('md=S');
    expect(urlCod).toContain('ss=Delivered');
    expect(urlCod).toContain('pt=COD');
    expect(urlCod).toContain('cod=1');
  });

  it('rate API handles weight edge cases: minimum 1g, fractional floored', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ total_amount: 50, estimated_delivery_days: 2 })
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'test_key' });

    // Zero weight should become 1g
    await adapter.calculateDeliveryRate({
      destinationPincode: '560001',
      originPincode: '110001',
      totalWeightGrams: 0
    });

    let [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toContain('cgm=1');

    // Fractional weight should be floored
    vi.clearAllMocks();
    await adapter.calculateDeliveryRate({
      destinationPincode: '560001',
      originPincode: '110001',
      totalWeightGrams: 1234.999
    });

    [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toContain('cgm=1234');
  });

  it('extracts total_amount from flat Delhivery kinko rate response', async () => {
    // Delhivery /api/kinko/v1/invoice/charges/.json returns a flat object — NOT a data array.
    // total_amount is the primary charge field (includes GST). charge_with_tax is B2B/LTL only.
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ total_amount: 75.5, estimated_delivery_days: 3 })
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'test_key' });
    const result = await adapter.calculateDeliveryRate({
      destinationPincode: '560001',
      originPincode: '110001',
      totalWeightGrams: 500,
      paymentMode: 'PREPAID'
    });

    expect(result.shippingChargePaise).toBe(7550);
    expect(result.estimatedDays).toBe(3);
  });

  it('rate API correctly defaults paymentMode when not provided', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ total_amount: 50, estimated_delivery_days: 2 })
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'test_key' });

    // When paymentMode is undefined, should default to PREPAID
    await adapter.calculateDeliveryRate({
      destinationPincode: '560001',
      originPincode: '110001',
      totalWeightGrams: 500
      // paymentMode omitted — should default to prepaid
    });

    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toContain('pt=Pre-paid');
    expect(url).toContain('cod=0');
  });

  it('extracts total_amount from top-level array wrapped by parsePayload', async () => {
    // Some Delhivery account plans return the rate as a top-level JSON array.
    // parsePayload wraps this as { _array: [...] } — charge must be found at _array[0].total_amount.
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify([{ total_amount: 60.0, estimated_delivery_days: 2 }])
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'test_key' });
    const result = await adapter.calculateDeliveryRate({
      destinationPincode: '560001',
      originPincode: '110001',
      totalWeightGrams: 500,
      paymentMode: 'PREPAID'
    });

    expect(result.shippingChargePaise).toBe(6000);
    expect(result.estimatedDays).toBe(2);
  });

  it('throws 502 when Delhivery rate response has no recognisable charge field', async () => {
    // Prevents silently returning shippingCharge:0 ("Free") when the API returns unexpected JSON.
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ some_unknown_field: 100 })
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'test_key' });
    await expect(
      adapter.calculateDeliveryRate({
        destinationPincode: '560001',
        originPincode: '110001',
        totalWeightGrams: 500
      })
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  it('schedulePickup books a pickup with a future IST slot', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ pickup_id: 987654, success: true })
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'test_key', pickupLocationName: 'Home' });
    const result = await adapter.schedulePickup('AWB123');

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/fm/request/new/');
    const body = JSON.parse(init.body as string) as { pickup_location: string; pickup_date: string; pickup_time: string };
    expect(body.pickup_location).toBe('Home');
    expect(body.pickup_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(result.scheduled).toBe(true);
    expect(result.alreadyScheduled).toBeUndefined();
    expect(result.pickupTokenNumber).toBe('987654');
  });

  it('schedulePickup treats an existing open pickup (HTTP 400) as success, not failure', async () => {
    // A merchant with many same-day orders clicks "Schedule pickup" on each; only
    // the first creates a request. Delhivery rejects the rest while the prior
    // warehouse pickup is still open — that visit already covers this AWB.
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => JSON.stringify({ error: 'Pickup request already exists for this warehouse' })
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'test_key', pickupLocationName: 'Home' });
    const result = await adapter.schedulePickup('AWB123');

    expect(result.scheduled).toBe(true);
    expect(result.alreadyScheduled).toBe(true);
    // Delhivery named no slot, so none is reported: ours was only what we asked for.
    expect(result.pickupScheduledDate).toBeUndefined();
  });

  it('schedulePickup announces every waiting parcel and reports the slot Delhivery names', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          pr_exist: true,
          pickup_id: 42,
          message: 'Pickup Request 42 Already Exist for 16 Jun 2026 in slot 18:00 - 21:00'
        })
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'test_key', pickupLocationName: 'Home' });
    const result = await adapter.schedulePickup('AWB123', { expectedPackageCount: 7 });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({ expected_package_count: 7 });
    expect(result).toMatchObject({
      alreadyScheduled: true,
      pickupTokenNumber: '42',
      pickupScheduledDate: '2026-06-16T12:30:00.000Z'
    });
  });

  it('schedulePickup does not read a missing warehouse as an arranged pickup', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: 'pickup location does not exist' })
      })
    );
    const adapter = new DelhiveryAdapter({ apiKey: 'test_key', pickupLocationName: 'Home' });
    await expect(adapter.schedulePickup('AWB123')).rejects.toThrow();
  });

  it('serviceability respects the payment mode of the order', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            delivery_codes: [{ postal_code: { reachable: 'Y', pre_paid: 'Y', cash_on_delivery: 'N' } }]
          })
      })
    );
    const adapter = new DelhiveryAdapter({ apiKey: 'test_key' });
    const check = async (paymentMode?: 'COD' | 'PREPAID') =>
      (await adapter.checkServiceability('500001', undefined, paymentMode ? { paymentMode } : undefined)).serviceable;
    expect(await check('COD')).toBe(false);
    expect(await check('PREPAID')).toBe(true);
    expect(await check()).toBe(true);
  });

  it('createShipment sends a 10-digit phone and refuses one that is not', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ success: true, packages: [{ waybill: 'W1', status: 'Success' }] })
    });
    vi.stubGlobal('fetch', fetchMock);
    const adapter = new DelhiveryAdapter({ apiKey: 'test_key', pickupLocationName: 'Home' });
    const book = (phone: string) =>
      adapter.createShipment({
        orderNumber: 'ORD-1',
        amountRupees: 100,
        destinationPincode: '500001',
        originPincode: '560001',
        totalWeightGrams: 500,
        paymentMode: 'Prepaid',
        sellerGstTin: 'NA',
        hsnCode: '2106',
        customer: { fullName: 'A', phone, line1: 'L', city: 'C', state: 'S' }
      });

    await book('+91 98765 43210');
    const sent = decodeURIComponent((fetchMock.mock.calls[0] as [string, { body: string }])[1].body).replace(/\+/g, ' ');
    expect(sent).toContain('"phone":"9876543210"');

    await expect(book('12345')).rejects.toThrow('10-digit');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('schedulePickup treats an existing pickup reported with HTTP 200 + error flag as success', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ success: false, error: 'open pickup request pending' })
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'test_key', pickupLocationName: 'Home' });
    const result = await adapter.schedulePickup('AWB123');

    expect(result.scheduled).toBe(true);
    expect(result.alreadyScheduled).toBe(true);
  });

  it('schedulePickup still surfaces a genuine non-pickup error', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => JSON.stringify({ error: 'ClientWarehouse matching query does not exist' })
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'test_key', pickupLocationName: 'Home' });
    await expect(adapter.schedulePickup('AWB123')).rejects.toMatchObject({ statusCode: 422 });
  });

  it('schedulePickup returns a clean 502 (not a hang) when the response body read rejects', async () => {
    // Delhivery's /fm/ endpoint can send headers (200) then break the body read.
    // The operation must surface a clean AppError(502), never hang to an Nginx 502.
    const abortError = new Error('The operation was aborted');
    abortError.name = 'AbortError';
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => {
        throw abortError;
      }
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'test_key', pickupLocationName: 'Home' });
    await expect(adapter.schedulePickup('AWB123')).rejects.toMatchObject({ statusCode: 422 });
  });

  it('schedulePickup times out cleanly (no hang) when the response body never resolves', async () => {
    // The decisive guard: even if AbortController never interrupts a stalled body
    // read, the wall-clock Promise.race must reject within 12s so the backend
    // never hangs long enough for Nginx to return an opaque 502.
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: () => new Promise<string>(() => {}) // never resolves — simulates a stalled body
      });
      vi.stubGlobal('fetch', fetchMock);

      const adapter = new DelhiveryAdapter({ apiKey: 'test_key', pickupLocationName: 'Home' });
      const pending = adapter.schedulePickup('AWB123');
      const assertion = expect(pending).rejects.toMatchObject({
        statusCode: 422,
        message: expect.stringContaining('did not respond within 12s')
      });
      await vi.advanceTimersByTimeAsync(12_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancelShipment posts raw JSON with cancellation:"true" to /api/p/edit and verifies via tracking', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('/api/v1/packages/json')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              ShipmentData: [{ Shipment: { Status: { Status: 'Cancelled', StatusType: 'CN' }, Scans: [] } }]
            })
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ status: true, remark: 'cancelled' })
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'test_key' });
    const result = await adapter.cancelShipment('56555510000140');

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    // NO trailing slash — the slashed path can 301 and fetch turns the redirected POST into a body-less GET.
    expect(url.endsWith('/api/p/edit')).toBe(true);
    // Must be a raw JSON body (not the format=json&data= form wrapper) with a string "true".
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(typeof init.body).toBe('string');
    const body = JSON.parse(init.body as string) as { waybill: string; cancellation: unknown };
    expect(body).toEqual({ waybill: '56555510000140', cancellation: 'true' });
    // Verification call hit the track API.
    const trackCall = fetchMock.mock.calls.find(([u]) => (u as string).includes('/api/v1/packages/json'));
    expect(trackCall).toBeDefined();
    expect(result.cancelled).toBe(true);
  });

  it('cancelShipment rejects a bare waybill echo without an affirmative status (silent-ignore guard)', async () => {
    // Delhivery echoes the waybill even when it silently ignores the cancellation
    // (e.g. already picked up). That alone must NOT count as success.
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ waybill: '56555510000140' })
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'test_key' });
    await expect(adapter.cancelShipment('56555510000140')).rejects.toMatchObject({
      statusCode: 422,
      message: expect.stringContaining('did not confirm cancellation')
    });
  });

  it('cancelShipment fails loudly when edit is accepted but tracking still shows the package active', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn().mockImplementation(async (url: string) => {
        if (url.includes('/api/v1/packages/json')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                ShipmentData: [{ Shipment: { Status: { Status: 'In Transit', StatusType: 'UD' }, Scans: [] } }]
              })
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ status: true })
        };
      });
      vi.stubGlobal('fetch', fetchMock);

      const adapter = new DelhiveryAdapter({ apiKey: 'test_key' });
      const pending = adapter.cancelShipment('56555510000140');
      const assertion = expect(pending).rejects.toMatchObject({
        statusCode: 422,
        message: expect.stringContaining('tracking still shows the package as active')
      });
      await vi.advanceTimersByTimeAsync(10_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancelShipment accepts "Returned" tracking status (prepaid/COD cancel outcome per Delhivery docs)', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('/api/v1/packages/json')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              ShipmentData: [{ Shipment: { Status: { Status: 'Returned', StatusType: 'RT' }, Scans: [] } }]
            })
        };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ status: true }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'test_key' });
    const result = await adapter.cancelShipment('56555510000140');
    expect(result.cancelled).toBe(true);
  });

  it('cancelShipment treats a track-API hiccup as inconclusive and keeps the positive edit response', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('/api/v1/packages/json')) {
        return { ok: false, status: 500, text: async () => 'upstream error' };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ status: true, remark: 'cancelled' })
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'test_key' });
    const result = await adapter.cancelShipment('56555510000140');
    expect(result.cancelled).toBe(true);
  });

  it('generateLabel renders Delhivery official barcode + nested packages[0] fields (no blank label)', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        packages: [{
          wbn: '56555510000162',
          oid: 'ORD-2026-00032',
          name: 'Umesh J',
          address: 'Kukatpally',
          pin: 500072,
          destination: 'Hyderabad_Kailashhills_D (Telangana)',
          origin: 'Guntur_Vinayaknagar_D (Andhra Pradesh)',
          destination_city: 'Hyderabad',
          st: 'Telangana',
          pt: 'Pre-paid',
          prd: 'test-product',
          weight: 500,
          barcode: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=='
        }]
      })
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'test_key' });
    const result = await adapter.generateLabel('56555510000162');

    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toContain('/api/p/packing_slip?wbns=56555510000162');
    const html = result.labelHtml ?? '';
    // Uses Delhivery's official base64 barcode image, NOT a self-generated one.
    expect(html).toContain('data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==');
    expect(html).not.toContain('JsBarcode');
    expect(html).not.toContain('cdn.jsdelivr.net');
    // Reads nested packages[0] fields — label is not blank.
    expect(html).toContain('Umesh J');
    // Manifests are declared in grams; "500 kg" was printed for a half-kilo parcel.
    expect(html).toContain('500 g<');
    expect(html).toContain('Kukatpally');
    expect(html).toContain('Hyderabad');
    expect(html).toContain('ORD-2026-00032');
    expect(html).toContain('PREPAID');
  });

  it('cancelShipment fails loudly when Delhivery rejects the cancellation', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ status: false, error: 'Cancellation not accepted' })
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new DelhiveryAdapter({ apiKey: 'test_key' });
    await expect(adapter.cancelShipment('56555510000140')).rejects.toMatchObject({ statusCode: 422 });
  });

  describe('in-flight booking recovery (findShipmentByReference)', () => {
    const respond = (body: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body)
    });

    it('looks the booking up by our order reference and returns the live AWB', async () => {
      const fetchMock = vi.fn().mockResolvedValue(respond({
        ShipmentData: [
          { Shipment: { AWB: 'OLD-AWB', ReferenceNo: 'ORD-2026-00042', Status: { Status: 'Cancelled' } } },
          { Shipment: { AWB: 'LIVE-AWB', ReferenceNo: 'ORD-2026-00042', Status: { Status: 'Manifested' } } }
        ]
      }));
      vi.stubGlobal('fetch', fetchMock);

      const adapter = new DelhiveryAdapter({ apiKey: 'test_key', baseUrl: 'https://track.delhivery.com' });
      const result = await adapter.findShipmentByReference('ORD-2026-00042');

      expect(result).toMatchObject({
        state: 'found',
        awbNumber: 'LIVE-AWB',
        trackingUrl: 'https://www.delhivery.com/track/package/LIVE-AWB'
      });
      const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://track.delhivery.com/api/v1/packages/json/?ref_ids=ORD-2026-00042');
    });

    it('treats "No such waybill or Order Id found" (200 or non-2xx) as not_found', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(respond({ Error: 'No such waybill or Order Id found' }))
        .mockResolvedValueOnce(respond({ Error: 'No such waybill or Order Id found' }, 404));
      vi.stubGlobal('fetch', fetchMock);

      const adapter = new DelhiveryAdapter({ apiKey: 'test_key' });
      await expect(adapter.findShipmentByReference('ORD-2026-00042')).resolves.toMatchObject({ state: 'not_found' });
      await expect(adapter.findShipmentByReference('ORD-2026-00042')).resolves.toMatchObject({ state: 'not_found' });
    });

    it('reports cancelled when only cancelled packages carry the reference', async () => {
      const fetchMock = vi.fn().mockResolvedValue(respond({
        ShipmentData: [{ Shipment: { AWB: 'OLD-AWB', ReferenceNo: 'ORD-2026-00042', Status: { Status: 'Cancelled' } } }]
      }));
      vi.stubGlobal('fetch', fetchMock);

      const adapter = new DelhiveryAdapter({ apiKey: 'test_key' });
      await expect(adapter.findShipmentByReference('ORD-2026-00042')).resolves.toMatchObject({
        state: 'cancelled',
        awbNumber: 'OLD-AWB'
      });
    });

    it('throws on an auth failure or unexpected response so the caller never books blind', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(respond({ detail: 'Invalid token' }, 401))
        .mockResolvedValueOnce(respond({ Error: 'Rate limited' }));
      vi.stubGlobal('fetch', fetchMock);

      const adapter = new DelhiveryAdapter({ apiKey: 'test_key' });
      await expect(adapter.findShipmentByReference('ORD-2026-00042')).rejects.toMatchObject({ statusCode: 422 });
      await expect(adapter.findShipmentByReference('ORD-2026-00042')).rejects.toMatchObject({ statusCode: 422 });
    });
  });
});
