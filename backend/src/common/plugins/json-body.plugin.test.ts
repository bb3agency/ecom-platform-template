import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerGlobalErrorHandler } from '@common/errors/error-handler';
import * as alerts from '@modules/notifications/notification-failure-alert';
import { registerCookiePlugin } from './cookie.plugin';
import { registerJsonBodyParser } from './json-body.plugin';
import { registerMultipartPlugin } from './multipart.plugin';

describe('requests that cannot be read', () => {
  let app: FastifyInstance;
  const alert = vi.spyOn(alerts, 'sendTechnicalFailureAlert');

  beforeEach(async () => {
    alert.mockReset().mockResolvedValue('sent');
    app = Fastify({ bodyLimit: 1_000, routerOptions: { ignoreTrailingSlash: true } });
    registerJsonBodyParser(app);
    await registerCookiePlugin(app);
    await registerMultipartPlugin(app);
    await registerGlobalErrorHandler(app);
    app.post('/echo', async (request) => ({ body: request.body }));
    app.get('/cookie', async (request) => decodeURIComponent(request.headers.cookie ?? ''));
    app.post('/upload', async (request) => {
      const file = await request.file();
      return { bytes: (await file?.toBuffer())?.length };
    });
    app.post('/fault', async () => {
      throw new Error('the shelf fell down');
    });
    for (const route of ['/api/v1/payments/webhook', '/api/v1/shipping/webhook', '/api/v1/notifications/webhook/meta-whatsapp']) {
      app.post(route, async (request) => ({ raw: Buffer.isBuffer(request.body) && request.body.toString() }));
    }
  });
  afterEach(() => app.close());

  const post = (url: string, payload: string | Buffer, contentType = 'application/json') =>
    app.inject({ method: 'POST', url, headers: { 'content-type': contentType }, payload });

  it.each(['apple', '{"a":', '{a:1}', "{'a':1}"])('answers 400 to the body %s', async (body) => {
    const response = await post('/echo', body);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'The request body could not be parsed.', statusCode: 400 }
    });
    expect(response.body).not.toContain('apple');
    expect(alert).not.toHaveBeenCalled();
  });

  it('answers 4xx to other unreadable requests', async () => {
    const statuses = [
      await post('/echo', Buffer.from('{"a":1}', 'utf16le'), 'application/json; charset=utf-16'),
      await post('/no-such-route', 'apple'),
      await post('/echo', 'a=b', 'application/x-www-form-urlencoded'),
      await post('/echo', `"${'a'.repeat(2_000)}"`),
      await app.inject({ url: '/cookie', headers: { cookie: 'cart_session=%E0%A4%A' } }),
      await post('/upload', 'a=b', 'multipart/form-data'),
      await post(
        '/upload',
        '--x\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\nabc',
        'multipart/form-data; boundary=x'
      )
    ].map((response) => response.statusCode);
    expect(statuses).toEqual([400, 400, 415, 413, 400, 400, 400]);
    expect(alert).not.toHaveBeenCalled();
  });

  it('reads JSON, and an empty body as {}', async () => {
    expect((await post('/echo', ' {"a":[1,"b"]} ')).json()).toEqual({ body: { a: [1, 'b'] } });
    expect((await post('/echo', '')).json()).toEqual({ body: {} });
    expect((await post('/echo', '  ')).json()).toEqual({ body: {} });
  });

  it('hands the provider webhooks their body as it came, readable or not', async () => {
    for (const url of ['/api/v1/payments/webhook', '/api/v1/shipping/webhook/', '/api/v1/notifications/webhook/meta-whatsapp?a=1']) {
      for (const body of [' {"a": 1} ', 'apple']) {
        const response = await post(url, body);
        expect(response.json()).toEqual({ raw: body });
      }
    }
  });

  it('still raises an alert when the route itself fails', async () => {
    expect((await post('/fault', '{}')).statusCode).toBe(500);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert).toHaveBeenCalledWith(expect.objectContaining({ errorMessage: 'the shelf fell down', route: '/fault' }));
  });
});
