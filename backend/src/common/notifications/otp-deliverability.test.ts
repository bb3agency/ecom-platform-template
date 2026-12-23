import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getDeliverableOtpChannels,
  isOtpChannelDeliverable,
  resolveOtpChannelForTemplate,
  resolveOtpDeliveryChannels,
  resolveOtpNotifyToggles
} from './otp-deliverability';

describe('otp-deliverability', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('treats email as undeliverable when NOTIFY_EMAIL_ENABLED is false and no Resend key', () => {
    vi.stubEnv('NOTIFY_EMAIL_ENABLED', 'false');
    vi.stubEnv('RESEND_API_KEY', '');
    const runtime = { NOTIFY_EMAIL_ENABLED: 'false', RESEND_API_KEY: '' };
    const toggles = resolveOtpNotifyToggles({ emailEnabled: true }, runtime);
    expect(isOtpChannelDeliverable('email', toggles, runtime)).toBe(false);
    expect(getDeliverableOtpChannels({ emailEnabled: true }, runtime)).toEqual([]);
  });

  it('treats email as deliverable when enabled and RESEND_API_KEY is set', () => {
    const runtime = { NOTIFY_EMAIL_ENABLED: 'true', RESEND_API_KEY: 're_test' };
    const toggles = resolveOtpNotifyToggles({ emailEnabled: true }, runtime);
    expect(isOtpChannelDeliverable('email', toggles, runtime)).toBe(true);
  });

  it('prefers email for admin OtpVerification when email is deliverable', () => {
    const runtime = {
      NOTIFY_EMAIL_ENABLED: 'true',
      RESEND_API_KEY: 're_test',
      NOTIFY_SMS_ENABLED: 'true',
      MSG91_AUTH_KEY: 'msg91'
    };
    const resolved = resolveOtpChannelForTemplate({
      templateKey: 'OtpVerification',
      storeFlags: {
        emailEnabled: true,
        smsEnabled: true,
        whatsappEnabled: false
      },
      primaryChannels: { OtpVerification: 'SMS' },
      runtime,
      preferEmail: true
    });
    expect(resolved.channel).toBe('email');
  });

  it('sends OTP only to the configured channels; WhatsApp is gated OUT when OTP_WHATSAPP_ENABLED is off', () => {
    const runtime = {
      NOTIFY_EMAIL_ENABLED: 'true',
      RESEND_API_KEY: 're_test',
      NOTIFY_WHATSAPP_ENABLED: 'true',
      META_WHATSAPP_ACCESS_TOKEN: 'tok',
      META_WHATSAPP_PHONE_NUMBER_ID: 'pid',
      OTP_WHATSAPP_ENABLED: 'false'
    };
    const { channels, primaryChannel } = resolveOtpDeliveryChannels({
      templateKey: 'CustomerOtpVerification',
      storeFlags: { emailEnabled: true, smsEnabled: false, whatsappEnabled: true },
      primaryChannels: { CustomerOtpVerification: ['EMAIL', 'WHATSAPP'] },
      runtime
    });
    expect(primaryChannel).toBe('email');
    expect(channels).toEqual(['email']);
  });

  it('fans OTP to email + WhatsApp when both are configured and OTP_WHATSAPP_ENABLED is on', () => {
    const runtime = {
      NOTIFY_EMAIL_ENABLED: 'true',
      RESEND_API_KEY: 're_test',
      NOTIFY_WHATSAPP_ENABLED: 'true',
      META_WHATSAPP_ACCESS_TOKEN: 'tok',
      META_WHATSAPP_PHONE_NUMBER_ID: 'pid',
      OTP_WHATSAPP_ENABLED: 'true'
    };
    const { channels } = resolveOtpDeliveryChannels({
      templateKey: 'CustomerOtpVerification',
      storeFlags: { emailEnabled: true, smsEnabled: false, whatsappEnabled: true },
      primaryChannels: { CustomerOtpVerification: ['EMAIL', 'WHATSAPP'] },
      runtime
    });
    expect(channels).toEqual(['email', 'whatsapp']);
  });

  it('sends only the single configured channel (WhatsApp) when that is all that is selected', () => {
    const runtime = {
      NOTIFY_WHATSAPP_ENABLED: 'true',
      META_WHATSAPP_ACCESS_TOKEN: 'tok',
      META_WHATSAPP_PHONE_NUMBER_ID: 'pid',
      OTP_WHATSAPP_ENABLED: 'true'
    };
    const { channels } = resolveOtpDeliveryChannels({
      templateKey: 'CustomerOtpVerification',
      storeFlags: { emailEnabled: false, smsEnabled: false, whatsappEnabled: true },
      primaryChannels: { CustomerOtpVerification: ['WHATSAPP'] },
      runtime
    });
    expect(channels).toEqual(['whatsapp']);
  });

  it('drops WhatsApp when configured+gated-on but WhatsApp is not deliverable (no creds)', () => {
    const runtime = {
      NOTIFY_EMAIL_ENABLED: 'true',
      RESEND_API_KEY: 're_test',
      NOTIFY_WHATSAPP_ENABLED: 'true',
      // No META_WHATSAPP_* credentials => WhatsApp undeliverable.
      OTP_WHATSAPP_ENABLED: 'true'
    };
    const { channels } = resolveOtpDeliveryChannels({
      templateKey: 'CustomerOtpVerification',
      storeFlags: { emailEnabled: true, smsEnabled: false, whatsappEnabled: true },
      primaryChannels: { CustomerOtpVerification: ['EMAIL', 'WHATSAPP'] },
      runtime
    });
    expect(channels).toEqual(['email']);
  });

  describe('with the Email switch turned off in the store settings', () => {
    const emailOff = { emailEnabled: false, smsEnabled: true, whatsappEnabled: false };
    const runtime = { RESEND_API_KEY: 're_test', SMS_PROVIDER: 'msg91', MSG91_AUTH_KEY: 'msg91' };

    it('still sends admin sign-in codes by email', () => {
      const input = {
        templateKey: 'OtpVerification' as const,
        storeFlags: emailOff,
        primaryChannels: { OtpVerification: ['EMAIL'] },
        runtime,
        preferEmail: true
      };
      const { channels, primaryChannel, toggles } = resolveOtpDeliveryChannels(input);
      expect(channels).toEqual(['email']);
      expect(isOtpChannelDeliverable(primaryChannel, toggles, runtime)).toBe(true);
      expect(resolveOtpChannelForTemplate(input).channel).toBe('email');
    });

    it('sends customer sign-in codes by SMS when the store can, as before', () => {
      const input = {
        templateKey: 'CustomerOtpVerification' as const,
        storeFlags: emailOff,
        primaryChannels: { CustomerOtpVerification: ['EMAIL', 'SMS'] },
        runtime
      };
      expect(resolveOtpDeliveryChannels(input).channels).toEqual(['sms']);
      expect(resolveOtpChannelForTemplate(input).availableChannels).toEqual(['sms']);
    });

    it('sends customer sign-in codes by email when nothing else can carry them', () => {
      const input = {
        templateKey: 'CustomerOtpVerification' as const,
        storeFlags: { ...emailOff, smsEnabled: false },
        primaryChannels: { CustomerOtpVerification: ['EMAIL'] },
        runtime
      };
      expect(resolveOtpDeliveryChannels(input).channels).toEqual(['email']);
      expect(resolveOtpChannelForTemplate(input).channel).toBe('email');
    });

    it('still refuses when there is no Resend key either', () => {
      expect(() =>
        resolveOtpDeliveryChannels({
          templateKey: 'OtpVerification',
          storeFlags: { ...emailOff, smsEnabled: false },
          primaryChannels: null,
          runtime: {},
          preferEmail: true
        })
      ).toThrow('OTP delivery is not configured');
    });
  });

  describe('every combination of store switches, chosen channels and the ops switch for WhatsApp codes', () => {
    const credentials = {
      RESEND_API_KEY: 're_test',
      SMS_PROVIDER: 'msg91',
      MSG91_AUTH_KEY: 'msg91',
      META_WHATSAPP_ACCESS_TOKEN: 'tok',
      META_WHATSAPP_PHONE_NUMBER_ID: 'pid'
    };
    const both = [false, true];
    const names = { EMAIL: 'email', SMS: 'sms', WHATSAPP: 'whatsapp' } as const;
    const lists = both.flatMap((email) =>
      both.flatMap((sms) =>
        both.map((whatsapp) => [
          ...(email ? (['EMAIL'] as const) : []),
          ...(sms ? (['SMS'] as const) : []),
          ...(whatsapp ? (['WHATSAPP'] as const) : [])
        ])
      )
    );
    const cases = both.flatMap((emailEnabled) =>
      both.flatMap((smsEnabled) =>
        both.flatMap((whatsappEnabled) =>
          both.flatMap((opsSwitch) =>
            lists.map((list) => ({ storeFlags: { emailEnabled, smsEnabled, whatsappEnabled }, opsSwitch, list }))
          )
        )
      )
    );
    const resolve = (input: (typeof cases)[number], admin: boolean) => {
      const templateKey = admin ? ('OtpVerification' as const) : ('CustomerOtpVerification' as const);
      const args = {
        templateKey,
        storeFlags: input.storeFlags,
        primaryChannels: input.list.length > 0 ? { [templateKey]: input.list } : null,
        runtime: { ...credentials, OTP_WHATSAPP_ENABLED: String(input.opsSwitch) },
        ...(admin ? { preferEmail: true } : {})
      };
      return { ...resolveOtpDeliveryChannels(args), single: resolveOtpChannelForTemplate(args) };
    };

    it('covers 128 customer and 128 admin cases', () => {
      expect(cases).toHaveLength(128);
    });

    it.each(cases)('customer: %j', (input) => {
      const { channels, single } = resolve(input, false);
      const usable = [
        ...(input.storeFlags.smsEnabled ? ['sms'] : []),
        ...(input.storeFlags.whatsappEnabled && input.opsSwitch ? ['whatsapp'] : []),
        ...(input.storeFlags.emailEnabled ? ['email'] : [])
      ];
      // Email carries the code when the store has nothing else that can.
      const deliverable = usable.length > 0 ? usable : ['email'];
      const chosen = input.list.map((name) => names[name]).filter((name) => deliverable.includes(name));
      expect(channels).toEqual(chosen.length > 0 ? chosen : [deliverable[0]]);
      expect(single.availableChannels).toEqual(deliverable);
      expect(deliverable).toContain(single.channel);
    });

    it.each(cases)('admin: %j', (input) => {
      const { channels, primaryChannel, single } = resolve(input, true);
      expect(primaryChannel).toBe('email');
      expect(channels[0]).toBe('email');
      expect(single.channel).toBe('email');
      expect(channels.includes('whatsapp')).toBe(
        input.opsSwitch && input.storeFlags.whatsappEnabled && input.list.includes('WHATSAPP')
      );
      expect(single.availableChannels.includes('whatsapp')).toBe(input.opsSwitch && input.storeFlags.whatsappEnabled);
    });
  });
});
