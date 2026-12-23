import { afterEach, describe, expect, it, vi } from 'vitest';
import { EmailRejectedError, ResendAdapter } from './resend.adapter';

describe('ResendAdapter', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends rendered template subject and html', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: 'email_123' })
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new ResendAdapter({
      apiKey: 'resend_key',
      fromEmail: 'noreply@example.com',
      baseUrl: 'https://api.resend.com'
    });

    const result = await adapter.sendEmail({
      to: 'user@example.com',
      template: 'OrderConfirmed',
      data: { orderId: 'order_123' }
    });

    expect(result.messageId).toBe('email_123');
    const [, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    if (typeof requestInit.body !== 'string') {
      throw new Error('Expected JSON string body');
    }
    const payload = JSON.parse(requestInit.body) as {
      subject: string;
      html: string;
    };
    expect(payload.subject).toContain('order_123');
    expect(payload.html).toContain('Order Confirmed');
  });

  it('surfaces the provider message + name when Resend returns a structured error', async () => {
    // Resend's 403 in test mode is the single most common first-deploy issue.
    // The thrown error must carry enough detail for an operator to fix the config
    // (verify a domain at resend.com/domains) without tailing JSON in the worker log.
    const errorBody = {
      statusCode: 403,
      name: 'validation_error',
      message:
        'You can only send testing emails to your own email address (account@example.com). To send emails to other recipients, please verify a domain at resend.com/domains.'
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        text: async () => JSON.stringify(errorBody)
      })
    );

    const adapter = new ResendAdapter({
      apiKey: 'resend_key',
      fromEmail: 'onboarding@resend.dev',
      baseUrl: 'https://api.resend.com'
    });

    await expect(
      adapter.sendEmail({
        to: 'ops@example.com',
        template: 'OpsActionOtp',
        data: { code: '123456', action: 'config-save', expiresAt: '2026-01-01T00:00:00Z' }
      })
    ).rejects.toThrow(/Resend request failed: 403.*validation_error.*verify a domain/);
  });

  it('falls back to the raw body when the response is not JSON', async () => {
    // Some upstream proxies / Resend WAF rejections return HTML or plain text. We
    // still want some signal in NotificationLog instead of a bare status code.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        text: async () => '<html><body>Bad Gateway</body></html>'
      })
    );

    const adapter = new ResendAdapter({
      apiKey: 'resend_key',
      fromEmail: 'noreply@example.com'
    });

    await expect(
      adapter.sendEmail({
        to: 'user@example.com',
        template: 'OrderConfirmed',
        data: { orderId: 'order_123' }
      })
    ).rejects.toThrow(/Resend request failed: 502.*Bad Gateway/);
  });

  it.each([
    [400, true],
    [422, true],
    [401, false],
    [403, false],
    [429, false],
    [500, false]
  ])('answer %i: refused for good = %s', async (status, refused) => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status, text: async () => JSON.stringify({ message: 'Invalid `to` field' }) })
    );
    const adapter = new ResendAdapter({ apiKey: 'resend_key', fromEmail: 'noreply@example.com' });
    const error: unknown = await adapter
      .sendEmail({ to: 'x', template: 'OrderConfirmed', data: { orderId: '1' } })
      .catch((sendError: unknown) => sendError);
    expect(error).toMatchObject({ message: `Resend request failed: ${status} — Invalid \`to\` field` });
    expect(error instanceof EmailRejectedError).toBe(refused);
  });

  it('sends the Idempotency-Key header only when a key is supplied (be-rel-09)', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: 'email_456' })
    });
    vi.stubGlobal('fetch', fetchMock);
    const adapter = new ResendAdapter({ apiKey: 'resend_key', fromEmail: 'noreply@example.com' });

    await adapter.sendEmail({
      to: 'user@example.com',
      template: 'OrderConfirmed',
      data: { orderId: 'order_123' },
      idempotencyKey: 'notifications:job_1:email'
    });
    await adapter.sendEmail({ to: 'user@example.com', template: 'OrderConfirmed', data: { orderId: 'order_123' } });

    const withKey = (fetchMock.mock.calls[0] as [string, RequestInit])[1].headers as Record<string, string>;
    const withoutKey = (fetchMock.mock.calls[1] as [string, RequestInit])[1].headers as Record<string, string>;
    expect(withKey['Idempotency-Key']).toBe('notifications:job_1:email');
    expect(withoutKey['Idempotency-Key']).toBeUndefined();
  });
});
