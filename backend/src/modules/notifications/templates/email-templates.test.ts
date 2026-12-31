import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BRAND } from './email-template-components';
import { renderNotificationEmail, supportedEmailTemplates } from './email-templates';

/** One regex per line, as backend/scripts/check-core-purity.mjs reads these two files. */
function readPatterns(fileName: string): RegExp[] {
  const path = join(__dirname, '../../../../..', fileName);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => new RegExp(line, 'i'));
}

describe('renderNotificationEmail', () => {
  it('renders OrderConfirmed with order-aware subject', async () => {
    const rendered = await renderNotificationEmail('OrderConfirmed', { orderId: 'order_123' });
    expect(rendered.subject).toContain('order_123');
    expect(rendered.html).toContain('Order Confirmed');
  });

  it('promises no dispatch or tracking for an order placed without delivery', async () => {
    const normal = await renderNotificationEmail('OrderConfirmed', { orderNumber: 'ORD-1' });
    expect(normal.html).toMatch(/dispatch/i);
    const noDelivery = await renderNotificationEmail('OrderConfirmed', { orderNumber: 'ORD-1', deliveryEnabled: false });
    expect(noDelivery.html).toContain('ORD-1');
    expect(noDelivery.html).not.toMatch(/dispatch|ship|on their way|track/i);
  });

  it('renders AdminShipmentReview with what happened and what to do', async () => {
    const rendered = await renderNotificationEmail('AdminShipmentReview', {
      orderNumber: 'ORD-9',
      awb: 'AWB-9',
      headline: 'Only part of the parcel was delivered',
      detail: 'No cash was recorded as collected.'
    });
    expect(rendered.subject).toBe('ORD-9: Only part of the parcel was delivered');
    expect(rendered.html).toContain('No cash was recorded as collected.');
    expect(rendered.html).toContain('AWB-9');
  });

  it('rejects unsupported template names', async () => {
    await expect(
      renderNotificationEmail('UnknownTemplate', {
        orderId: 'order_123'
      })
    ).rejects.toThrow('Unsupported email template');
  });

  it('renders PasswordReset template with email in body', async () => {
    const rendered = await renderNotificationEmail('PasswordReset', {
      email: 'user@example.com',
      resetUrl: 'http://localhost:3101/reset-password?token=abc123'
    });
    expect(rendered.subject).toContain('password');
    expect(rendered.html).toContain('user@example.com');
    expect(rendered.html).toContain('http://localhost:3101/reset-password?token=abc123');
  });

  it('renders OtpVerification template with otp in body', async () => {
    const rendered = await renderNotificationEmail('OtpVerification', {
      otp: '123456'
    });
    expect(rendered.subject).toContain('login code');
    expect(rendered.html).toContain('123456');
  });

  it('renders CustomerOtpVerification with store-branded subject and anti-sharing message', async () => {
    const rendered = await renderNotificationEmail('CustomerOtpVerification', {
      otp: '654321',
      storeName: 'Acme Shop'
    });
    expect(rendered.subject).toContain('Acme Shop');
    expect(rendered.html).toContain('654321');
    expect(rendered.html).toContain('Acme Shop');
    expect(rendered.html).toContain('never ask you for it');
  });

  it('says that a code is for changing the account, not for signing in (N6-3)', async () => {
    const data = { otp: '654321', storeName: 'Acme Shop' };
    const change = await renderNotificationEmail('CustomerOtpVerification', {
      ...data,
      purpose: 'identifier-change',
      expiresInMinutes: 10
    });
    expect(change.subject).toBe('Your code to confirm a change to your Acme Shop account');
    expect(change.html).toContain('654321');
    expect(change.html).toContain('change the email address or phone number');
    expect(change.html).toContain('10 minutes');
    expect(change.html).toContain('If you did not ask for this change');
    expect(change.html).not.toMatch(/sign-in|Welcome back|5 minutes/);

    const signIn = await renderNotificationEmail('CustomerOtpVerification', data);
    expect(signIn.subject).toBe('Your sign-in code for Acme Shop');
    expect(signIn.html).toContain('complete your sign-in. The code expires in 5 minutes.');
  });

  it('renders CustomerOtpVerification with the BRAND name when storeName is missing', async () => {
    const rendered = await renderNotificationEmail('CustomerOtpVerification', {
      otp: '111222'
    });
    expect(rendered.subject).toContain(BRAND.name);
    expect(rendered.html).toContain('111222');
    expect(rendered.html).toContain(BRAND.name);
  });

  it('renders NotificationDeliveryFailure with channel and recipient context', async () => {
    const rendered = await renderNotificationEmail('NotificationDeliveryFailure', {
      template: 'OrderShipped',
      channel: 'WHATSAPP',
      recipient: '9876543210',
      errorMessage: 'Meta API timeout',
      failureStage: 'OUTBOX_DISPATCH',
      queueName: 'notifications',
      jobName: 'send-primary',
      jobId: 'job_123',
      outboxMessageId: 'outbox_123'
    });
    expect(rendered.subject).toContain('Notification delivery failure');
    expect(rendered.html).toContain('WHATSAPP');
    expect(rendered.html).toContain('9876543210');
    expect(rendered.html).toContain('Meta API timeout');
    expect(rendered.html).toContain('OUTBOX_DISPATCH');
    expect(rendered.html).toContain('send-primary');
    expect(rendered.html).toContain('outbox_123');
  });

  it('renders AdminInviteSetup template with admin setup URL and expiry', async () => {
    const rendered = await renderNotificationEmail('AdminInviteSetup', {
      email: 'merchant@example.com',
      setupUrl: 'https://client.example.com/admin/setup?token=abc',
      expiresAt: '2026-05-13T00:00:00.000Z'
    });
    expect(rendered.subject).toContain('merchant admin setup invite');
    expect(rendered.html).toContain('merchant@example.com');
    expect(rendered.html).toContain('/admin/setup?token=abc');
    expect(rendered.html).toMatch(/13 May 2026, 5:30 am \(IST\)/);
  });

  it.each(['AdminInviteSetup', 'OpsInviteSetup', 'OpsActionOtp'])('shows the %s expiry in Indian time', async (template) => {
    const { html } = await renderNotificationEmail(template, { expiresAt: '2026-12-22T19:00:00.000Z' });
    expect(html).toMatch(/23 Dec 2026, 12:30 am \(IST\)/);
    expect(html).not.toContain('2026-12-22T19:00');
    expect((await renderNotificationEmail(template, {})).html).toContain('N/A');
  });

  it('states the 5 minutes an admin sign-in code is really valid', async () => {
    const { html } = await renderNotificationEmail('OtpVerification', { otp: '123456' });
    expect(html).toContain('valid for 5 minutes');
    expect(html).not.toContain('10 minutes');
  });

  it('renders FailedDelivery with the order and the AWB', async () => {
    const rendered = await renderNotificationEmail('FailedDelivery', { orderId: 'uuid', orderNumber: 'ORD-7', awb: 'AWB-7' });
    expect(rendered.subject).toBe('We could not deliver your order ORD-7');
    expect(rendered.html).toContain('ORD-7');
    expect(rendered.html).toContain('AWB-7');
  });

  it('says in the REFUNDED return email what really happened to the money', async () => {
    const line = 'return accepted — our team will contact you shortly to arrange your refund';
    const byHand = await renderNotificationEmail('ReturnRequestUpdate', {
      orderNumber: 'ORD-1',
      returnStatus: 'REFUNDED',
      returnStatusLine: line
    });
    expect(byHand.html).toContain('Return accepted — our team will contact you shortly to arrange your refund.');
    const withoutLine = await renderNotificationEmail('ReturnRequestUpdate', { orderNumber: 'ORD-1', returnStatus: 'REFUNDED' });
    for (const { html } of [byHand, withoutLine]) {
      expect(html).toContain('Return completed');
      expect(html).not.toMatch(/has been processed|refund processed|business days/i);
    }
  });

  it.each([
    ['ReturnRequestUpdate', { returnStatus: 'APPROVED', note: "O'Brien & Sons" }],
    ['AdminNewOrder', { customerName: "O'Brien & Sons" }],
    ['AdminLocalOrder', { customerName: 'A', deliveryAddress: "O'Brien & Sons" }],
    ['CustomerOtpVerification', { storeName: "O'Brien & Sons" }],
    ['LowStockAlert', { items: [{ sku: "O'Brien & Sons", quantity: 1, lowStockThreshold: 2 }] }],
    ['NotificationDeliveryFailure', { errorMessage: "O'Brien & Sons" }],
    ['OpsActionOtp', { action: "O'Brien & Sons" }],
    ['ProcessRestartAlert', { clientName: "O'Brien & Sons" }]
  ])('escapes a name or note in %s once, so it reads as it was typed', async (template, data) => {
    const { html } = await renderNotificationEmail(template, data);
    expect(html).toContain('O&#x27;Brien &amp; Sons');
    expect(html).not.toMatch(/&amp;(#|amp;|lt;|gt;|quot;)/);
  });

  it.each([
    ['initiate-razorpay-refund', 'Razorpay Dashboard', 'can be replayed'],
    ['create-shipment', 'can be replayed', 'Retry refund']
  ])('tells staff what they can really do about a lost %s job (H8-1)', async (jobName, says, saysNot) => {
    const { html } = await renderNotificationEmail('NotificationDeliveryFailure', { jobName, terminalFailure: true });
    expect(html).toContain(says);
    expect(html).not.toContain(saysNot);
  });

  it('writes the restart time as a date in Indian time', async () => {
    const { html } = await renderNotificationEmail('ProcessRestartAlert', { scheduledFor: '2026-12-22T09:15:00.000Z' });
    expect(html).toContain('22 Dec 2026');
    expect(html).toContain('2:45');
    expect(html).not.toContain('2026-12-22T');
  });

  it('keeps markup in a customer value as plain text', async () => {
    const { html } = await renderNotificationEmail('ReturnRequestUpdate', { returnStatus: 'REJECTED', note: '<b>x</b>' });
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(html).not.toContain('<b>x</b>');
  });

  it('writes the store name in the subject as it was typed', async () => {
    const { subject } = await renderNotificationEmail('CustomerOtpVerification', { otp: '1', storeName: 'Fresh & Co' });
    expect(subject).toBe('Your sign-in code for Fresh & Co');
  });

  it('renders LowStockAlert with sku rows in body', async () => {
    const rendered = await renderNotificationEmail('LowStockAlert', {
      items: [{ sku: 'SKU-123', quantity: 2, lowStockThreshold: 5 }]
    });
    expect(rendered.subject).toContain('Low stock alert');
    expect(rendered.html).toContain('SKU-123');
  });
});

describe('the brand in the emails', () => {
  afterEach(() => vi.unstubAllEnvs());

  // Known clients, their old address, tagline and colours. A client's own name is allowed in its own repo.
  const ownNames = readPatterns('core-purity-allow.txt');
  const otherClients = [
    ...readPatterns('core-purity-denylist.txt'),
    /raghava/i,
    /sbgs|sai baba/i,
    /natural · organic/i,
    /#(23403d|1a2e2c|ec6e55|faf3ef)/i
  ].filter((pattern) => !ownNames.some((own) => own.source.toLowerCase() === pattern.source.toLowerCase()));

  it('knows the clients to look for', () => {
    expect(readPatterns('core-purity-denylist.txt').length).toBeGreaterThan(0);
  });

  it.each(supportedEmailTemplates)('names no other client in %s', async (template) => {
    const variants = [{}, { purpose: 'identifier-change' }, { deliveryEnabled: false }, { returnStatus: 'REFUNDED' }];
    for (const data of variants) {
      const { subject, html } = await renderNotificationEmail(template, data);
      expect(html).toContain(BRAND.name);
      for (const pattern of otherClients) expect(`${subject}\n${html}`).not.toMatch(pattern);
    }
  });

  it.each(supportedEmailTemplates)('puts the saved store name in %s when the sender passes it on', async (template) => {
    const { subject, html } = await renderNotificationEmail(template, { storeName: 'Acme Shop' });
    expect(html).toContain('Acme Shop. All rights reserved.');
    expect(`${subject}\n${html}`).not.toContain(BRAND.name);
  });

  it('falls back to the BRAND name when the saved store name is blank', async () => {
    const { subject } = await renderNotificationEmail('PasswordReset', { storeName: '  ' });
    expect(subject).toBe(`Reset your password — ${BRAND.name}`);
  });

  it('shows the address of this deployment at the bottom unless BRAND sets one', async () => {
    vi.stubEnv('STOREFRONT_URL', 'https://shop.example.com/');
    const { html } = await renderNotificationEmail('OrderDelivered', {});
    expect(html).toContain((BRAND.websiteUrl || 'shop.example.com').replace(/^https?:\/\//, ''));
  });
});
