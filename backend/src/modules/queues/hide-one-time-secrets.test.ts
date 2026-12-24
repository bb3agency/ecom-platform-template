import { describe, expect, it } from 'vitest';
import { hideOneTimeSecrets, HIDDEN } from './hide-one-time-secrets';

describe('hideOneTimeSecrets', () => {
  it('shortens job data and leaves the original alone', () => {
    const job = {
      id: 'otp:email:9876543210:1',
      data: {
        to: 'person@example.com',
        template: 'OpsActionOtp',
        data: { code: '123456', otp: 654321, nested: [{ inviteToken: 'abc', newPassword: 'pw' }] }
      }
    };
    const before = structuredClone(job);

    expect(hideOneTimeSecrets(job)).toEqual({
      id: 'otp:email:9876543210:1',
      data: {
        to: 'person@example.com',
        template: 'OpsActionOtp',
        data: { code: HIDDEN, otp: HIDDEN, nested: [{ inviteToken: HIDDEN, newPassword: HIDDEN }] }
      }
    });
    expect(job).toEqual(before);
  });

  it('hides them inside links and text', () => {
    expect(hideOneTimeSecrets('https://shop.example/reset-password?token=abc.def&lang=en')).toBe(
      `https://shop.example/reset-password?token=${HIDDEN}&lang=en`
    );
    expect(hideOneTimeSecrets('sending OTP 123456 to 9876543210')).toBe(`sending OTP ${HIDDEN} to 9876543210`);
    expect(hideOneTimeSecrets('{"otp":"123456","setupToken": "abc"}')).toBe(`{"otp":"${HIDDEN}","setupToken": "${HIDDEN}"}`);
  });

  it('keeps what an operator needs to find the cause of a failure', () => {
    const createdAt = new Date();
    const value = {
      name: 'send-email',
      failedReason: 'Request failed with status code 422 for order 100234',
      error: { code: 'P2002', statusCode: 409 },
      address: { pincode: '560001' },
      amount: 123456,
      createdAt,
      token: null
    };
    expect(hideOneTimeSecrets(value)).toEqual(value);
  });
});
