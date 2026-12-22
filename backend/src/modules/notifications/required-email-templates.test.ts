import { describe, expect, it } from 'vitest';
import { renderNotificationEmail } from './templates/email-templates';

/**
 * Email templates are owned by each client repo and are never synced, but shared code sends
 * them by name. A template a client lacks is an email that is silently never delivered, so
 * this shared test fails the sync instead. Add a name here when shared code starts sending it.
 */
const REQUIRED_TEMPLATES = [
  'OrderConfirmed',
  'PaymentFailed',
  'OrderShipped',
  'OutForDelivery',
  'LocalOrderOutForDelivery',
  'OrderDelivered',
  'OrderCancelled',
  'AdminNewOrder',
  'AdminLocalOrder',
  'AdminShipmentReview',
  'ReturnRequestUpdate',
  'LowStockAlert',
  'OtpVerification',
  'CustomerOtpVerification',
  'AccountIdentifierChanged',
  'NotificationDeliveryFailure',
  'StoreSetupIncomplete',
  'PasswordReset',
  'AdminInviteSetup',
  'OpsInviteSetup',
  'OpsActionOtp',
  'ProcessRestartAlert'
];

describe('email templates shared code depends on', () => {
  it.each(REQUIRED_TEMPLATES)('this client can render %s', async (template) => {
    const rendered = await renderNotificationEmail(template, {});
    expect(rendered.subject.trim()).not.toBe('');
    expect(rendered.html).toContain('<html');
  });

  it('names the store, the missing details and where to enter them', async () => {
    const { subject, html } = await renderNotificationEmail('StoreSetupIncomplete', {
      clientName: "Acme's",
      missing: [{ label: 'Store Address', effect: 'Invoices cannot be created without it.' }]
    });
    expect(subject).toBe("[Action needed] Acme's: store details are missing");
    expect(html).toContain('Store Address');
    expect(html).toContain('Invoices cannot be created without it.');
    expect(html).toContain('open Settings, then Store');
    expect(html).not.toMatch(/&amp;#|failure/i);
  });

  it('tells a customer what changed on their account, and when, in local time', async () => {
    const { subject, html } = await renderNotificationEmail('AccountIdentifierChanged', {
      storeName: 'Acme',
      identifierLabel: 'mobile number',
      changedAt: '2026-12-22T10:00:00.000Z'
    });
    expect(subject).toContain('mobile number');
    expect(html).toContain('Acme');
    expect(html).toMatch(/3:30/);
  });
});
