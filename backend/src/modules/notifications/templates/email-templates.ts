import { AppError } from '@common/errors/app-error';
import { ERROR_CODES } from '@common/errors/error-codes';
import { render } from '@react-email/render';
import { type ReactElement } from 'react';
import {
  BRAND,
  withStoreName,
  StoreSetupIncompleteEmail,
  type MissingStoreDetailRow,
  AccountIdentifierChangedEmail,
  AdminInviteSetupEmail,
  CustomerOtpVerificationEmail,
  IdentifierChangeCodeEmail,
  LowStockAlertEmail,
  NotificationDeliveryFailureEmail,
  OtpVerificationEmail,
  OrderCancelledEmail,
  ReturnRequestUpdateEmail,
  OrderConfirmedEmail,
  AdminNewOrderEmail,
  AdminLocalOrderEmail,
  AdminShipmentReviewEmail,
  OrderDeliveredEmail,
  FailedDeliveryEmail,
  OrderShippedEmail,
  OutForDeliveryEmail,
  LocalOrderOutForDeliveryEmail,
  PasswordResetEmail,
  PaymentFailedEmail,
  OpsInviteSetupEmail,
  OpsActionOtpEmail,
  ProcessRestartAlertEmail
} from './email-template-components';

export const supportedEmailTemplates = [
  'OrderConfirmed',
  'PaymentFailed',
  'OrderShipped',
  'OutForDelivery',
  'LocalOrderOutForDelivery',
  'OrderDelivered',
  'FailedDelivery',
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
] as const;

export type EmailTemplateName = (typeof supportedEmailTemplates)[number];

type RenderedEmail = {
  subject: string;
  html: string;
};

/**
 * For link targets only. Every other value is passed on as plain text: React escapes it on
 * render and subjects are plain text, so escaping it here too shows "&#39;" to the reader.
 */
function escapeHtml(input: unknown): string {
  return String(input)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const toText = (value: unknown): string => String(value);

const textOr = (value: unknown, fallback: string): string => (typeof value === 'string' && value ? value : fallback);

/** A date a person can read, in the store's time zone. */
function formatTime(value: unknown, fallback: string): string {
  const date = new Date(typeof value === 'string' ? value : NaN);
  if (Number.isNaN(date.getTime())) return textOr(value, fallback);
  return `${date.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })} (IST)`;
}

export async function renderNotificationEmail(template: string, data: Record<string, unknown>): Promise<RenderedEmail> {
  if (!supportedEmailTemplates.includes(template as EmailTemplateName)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Unsupported email template: ${template}`, 400);
  }

  // The saved store name when the sender passes it on, else the name in BRAND.
  const storeName = textOr(typeof data.storeName === 'string' ? data.storeName.trim() : '', BRAND.name);
  const toHtml = (email: ReactElement): Promise<string> => render(withStoreName(storeName, email));

  const orderId = data.orderId ? toText(data.orderId) : 'N/A';
  // Use human-readable orderNumber when available, fall back to orderId UUID
  const orderRef = data.orderNumber ? toText(data.orderNumber) : orderId;

  switch (template as EmailTemplateName) {
    case 'OrderConfirmed':
      return {
        subject: `Order confirmed — ${orderRef}`,
        html: await toHtml(OrderConfirmedEmail(orderRef, { hasDelivery: data.deliveryEnabled !== false }))
      };
    case 'PaymentFailed':
      return {
        subject: `Payment failed — action required for ${orderRef}`,
        html: await toHtml(PaymentFailedEmail(orderRef))
      };
    case 'OrderShipped': {
      const shippedOptions: { trackingUrl?: string; awb?: string; estimatedDays?: number } = {};
      if (typeof data.trackingUrl === 'string') shippedOptions.trackingUrl = data.trackingUrl;
      if (typeof data.awb === 'string') shippedOptions.awb = data.awb;
      if (typeof data.estimatedDays === 'number') shippedOptions.estimatedDays = data.estimatedDays;
      return {
        subject: `Your order ${orderRef} has been shipped`,
        html: await toHtml(OrderShippedEmail(orderRef, shippedOptions))
      };
    }
    case 'AdminNewOrder': {
      const customerName = typeof data.customerName === 'string' && data.customerName.trim() ? data.customerName.trim() : 'A customer';
      const amount = typeof data.amount === 'string' ? data.amount : '';
      const paymentMode = typeof data.paymentMode === 'string' ? data.paymentMode : '';
      return {
        subject: 'New order ' + orderRef + ' — ' + (amount || 'review in admin panel'),
        html: await toHtml(AdminNewOrderEmail({ orderRef, customerName, amount, paymentMode }))
      };
    }
    case 'AdminLocalOrder': {
      const customerName = typeof data.customerName === 'string' && data.customerName.trim() ? data.customerName.trim() : 'A customer';
      const amount = typeof data.amount === 'string' ? data.amount : '';
      const paymentMode = typeof data.paymentMode === 'string' ? data.paymentMode : '';
      const deliveryAddress = typeof data.deliveryAddress === 'string' ? data.deliveryAddress : '';
      const customerPhone = typeof data.customerPhone === 'string' ? data.customerPhone : '';
      return {
        subject: 'Local delivery order ' + orderRef + ' — ' + (amount || 'review in admin panel'),
        html: await toHtml(
          AdminLocalOrderEmail({ orderRef, customerName, amount, paymentMode, deliveryAddress, customerPhone })
        )
      };
    }
    case 'AdminShipmentReview': {
      const headline = typeof data.headline === 'string' && data.headline ? data.headline : 'The courier reports a problem';
      const detail = typeof data.detail === 'string' ? data.detail : '';
      const awb = typeof data.awb === 'string' && data.awb ? data.awb : 'n/a';
      return {
        subject: `${orderRef}: ${headline}`,
        html: await toHtml(AdminShipmentReviewEmail({ orderRef, awb, headline, detail }))
      };
    }
    case 'OutForDelivery':
      return {
        subject: `Your order ${orderRef} is out for delivery today`,
        html: await toHtml(OutForDeliveryEmail(orderRef))
      };
    case 'LocalOrderOutForDelivery':
      return {
        subject: `Your order ${orderRef} is out for delivery today`,
        html: await toHtml(LocalOrderOutForDeliveryEmail(orderRef))
      };
    case 'OrderDelivered':
      return {
        subject: `Your order ${orderRef} has been delivered`,
        html: await toHtml(OrderDeliveredEmail(orderRef))
      };
    case 'FailedDelivery':
      return {
        subject: `We could not deliver your order ${orderRef}`,
        html: await toHtml(FailedDeliveryEmail(orderRef, textOr(data.awb, '')))
      };
    case 'OrderCancelled':
      return {
        subject: `Your order ${orderRef} has been cancelled`,
        html: await toHtml(OrderCancelledEmail(orderRef))
      };
    case 'ReturnRequestUpdate': {
      const returnStatus =
        typeof data.returnStatus === 'string' && data.returnStatus.trim()
          ? data.returnStatus.trim()
          : 'updated';
      const note =
        typeof data.note === 'string' && data.note.trim() ? data.note.trim() : undefined;
      return {
        subject: `Update on your return request for ${orderRef}`,
        html: await toHtml(
          ReturnRequestUpdateEmail(orderRef, returnStatus, note, textOr(data.returnStatusLine, ''))
        )
      };
    }
    case 'LowStockAlert':
      {
        const items = Array.isArray(data.items)
          ? data.items
              .map((item) => {
                if (!item || typeof item !== 'object') {
                  return null;
                }
                const row = item as Record<string, unknown>;
                return {
                  sku: toText(row.sku ?? 'N/A'),
                  quantity: Number(row.quantity ?? 0),
                  lowStockThreshold: Number(row.lowStockThreshold ?? 0)
                };
              })
              .filter((item): item is { sku: string; quantity: number; lowStockThreshold: number } => item !== null)
          : [];

      return {
        subject: `Low stock alert — ${items.length} variant${items.length === 1 ? '' : 's'} below threshold`,
        html: await toHtml(LowStockAlertEmail(items))
      };
      }
    case 'OtpVerification':
      {
        const otp = toText(data.otp ?? 'N/A');
      return {
        subject: `Your admin login code — ${storeName}`,
        html: await toHtml(OtpVerificationEmail(otp, storeName))
      };
      }
    case 'CustomerOtpVerification':
      {
        const otp = toText(data.otp ?? 'N/A');
        if (data.purpose === 'identifier-change') {
          return {
            subject: `Your code to confirm a change to your ${storeName} account`,
            html: await toHtml(IdentifierChangeCodeEmail(otp, storeName, Number(data.expiresInMinutes)))
          };
        }
        return {
          subject: `Your sign-in code for ${storeName}`,
          html: await toHtml(CustomerOtpVerificationEmail(otp, storeName))
        };
      }
    case 'AccountIdentifierChanged':
      {
        const identifierLabel = textOr(data.identifierLabel, 'account details');
        return {
          subject: `Security alert: your ${identifierLabel} was changed`,
          html: await toHtml(
            AccountIdentifierChangedEmail(
              storeName,
              identifierLabel,
              formatTime(data.changedAt ?? new Date().toISOString(), 'just now')
            )
          )
        };
      }
    case 'StoreSetupIncomplete':
      {
        const clientName = textOr(data.clientName, 'Your store');
        const missing = Array.isArray(data.missing) ? (data.missing as MissingStoreDetailRow[]) : [];
        return {
          subject: `[Action needed] ${clientName}: store details are missing`,
          html: await toHtml(StoreSetupIncompleteEmail(clientName, missing))
        };
      }
    case 'NotificationDeliveryFailure':
      {
        const template = toText(data.template ?? 'UnknownTemplate');
        const channel = toText(data.channel ?? 'UNKNOWN');
        const recipient = toText(data.recipient ?? 'unknown');
        const errorMessage = toText(data.errorMessage ?? 'Unknown delivery error');
        const domain = toText(data.domain ?? 'system');
        const component = toText(data.component ?? 'unknown-component');
        const failureStage = toText(data.failureStage ?? 'UNKNOWN');
        const queueName = toText(data.queueName ?? 'unknown');
        const jobName = toText(data.jobName ?? 'unknown');
        const jobId = toText(data.jobId ?? 'unknown');
        const outboxMessageId = toText(data.outboxMessageId ?? 'n/a');
        const route = toText(data.route ?? 'n/a');
        const method = toText(data.method ?? 'n/a');
        const statusCode = toText(data.statusCode ?? 500);
        const terminalFailure = toText(data.terminalFailure ?? false);
        const clientName = toText(data.clientName ?? 'Unknown Client');
        const websiteUrl = toText(data.websiteUrl ?? 'https://unknown-client.local');
        return {
          subject: `[Alert] Notification delivery failure — ${template}`,
          html: await toHtml(
            NotificationDeliveryFailureEmail({
              template,
              channel,
              recipient,
              errorMessage,
              domain,
              component,
              failureStage,
              queueName,
              jobName,
              jobId,
              outboxMessageId,
              route,
              method,
              statusCode,
              terminalFailure,
              clientName,
              websiteUrl
            })
          )
        };
      }
    case 'PasswordReset':
      {
        const email = toText(data.email ?? 'N/A');
        // Escaped as a link target: this value is interpolated into an
        // href and link text, so an unescaped quote would break out of the attribute.
        // The URL is server-built today, but the template must not depend on that.
        const resetUrl = escapeHtml(typeof data.resetUrl === 'string' ? data.resetUrl : 'N/A');
        return {
          subject: `Reset your password — ${storeName}`,
          html: await toHtml(PasswordResetEmail(email, resetUrl))
        };
      }
    case 'OpsInviteSetup':
      {
        const email = toText(data.email ?? 'N/A');
        const setupUrl = escapeHtml(data.setupUrl ?? 'N/A');
        const expiresAt = formatTime(data.expiresAt, 'N/A');
        return {
          subject: `Your ops account setup invite — ${storeName}`,
          html: await toHtml(OpsInviteSetupEmail(email, setupUrl, expiresAt))
        };
      }
    case 'AdminInviteSetup':
      {
        const email = toText(data.email ?? 'N/A');
        const setupUrl = escapeHtml(data.setupUrl ?? 'N/A');
        const expiresAt = formatTime(data.expiresAt, 'N/A');
        return {
          subject: `Your merchant admin setup invite — ${storeName}`,
          html: await toHtml(AdminInviteSetupEmail(email, setupUrl, expiresAt, storeName))
        };
      }
    case 'OpsActionOtp':
      {
        const action = toText(data.action ?? 'ops-write');
        const code = toText(data.code ?? 'N/A');
        const expiresAt = formatTime(data.expiresAt, 'N/A');
        return {
          subject: `Ops authorization code — ${action}`,
          html: await toHtml(OpsActionOtpEmail(action, code, expiresAt))
        };
      }
    case 'ProcessRestartAlert':
      {
        const requestedBy = toText(data.requestedBy ?? 'unknown');
        const scheduledFor = formatTime(data.scheduledFor, 'unknown');
        const jobId = toText(data.jobId ?? 'unknown');
        const clientName = toText(data.clientName ?? 'Unknown Client');
        const websiteUrl = toText(data.websiteUrl ?? 'https://unknown-client.local');
        return {
          subject: `[ACTION REQUIRED] Process restart triggered — ${clientName}`,
          html: await toHtml(ProcessRestartAlertEmail({ requestedBy, scheduledFor, jobId, clientName, websiteUrl }))
        };
      }
  }
}
