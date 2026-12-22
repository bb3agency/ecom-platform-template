import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import { canonicalJson } from './ops-audit-chain';

/**
 * Lets `verifyEmailOtp` know which HTTP request it is running in without every action passing it.
 * Set by `OpsService.runOtpProtected`.
 */
export interface OpsOtpRequestContext {
  requestHash: string;
  /** Set once this request (not an earlier one) has used the code. */
  claimedChallengeId: string | null;
}

export const opsOtpRequestContext = new AsyncLocalStorage<OpsOtpRequestContext>();

/** Identifies "the same request": same operator, route, target and body. The code itself is left out. */
export function hashOpsOtpRequest(input: { opsUserId: string; method: string; url: string; body: unknown }): string {
  const fields = { ...((input.body ?? {}) as Record<string, unknown>) };
  delete fields.otpCode;
  return crypto
    .createHash('sha256')
    .update(canonicalJson([input.opsUserId, input.method, input.url, fields]))
    .digest('hex');
}
