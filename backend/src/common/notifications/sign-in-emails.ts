/**
 * Emails people need to get into their account or to confirm an ops action. The Email switch in the
 * store settings turns customer notifications off; these are sent regardless.
 */
const SIGN_IN_EMAIL_TEMPLATES: ReadonlySet<string> = new Set([
  'OtpVerification',
  'CustomerOtpVerification',
  'OpsActionOtp',
  'OpsInviteSetup',
  'AdminInviteSetup',
  'PasswordReset'
]);

export function isSignInEmail(template: string): boolean {
  return SIGN_IN_EMAIL_TEMPLATES.has(template);
}
