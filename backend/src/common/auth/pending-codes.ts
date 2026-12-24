import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { normalisePhone } from '@common/rate-limit/phone-number';

const hashEmail = (email: string): string =>
  crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex');

/** Set for a minute after a password reset link was sent to this address. */
export const resetLinkPauseKey = (email: string): string => `auth:reset-pause:${hashEmail(email)}`;

type CodeOwner = { id: string; email: string | null; phone: string | null };

/**
 * Removes the unused codes that were sent to an account: sign-in codes and codes for changing the
 * email or mobile number. Call it after a password reset or identifier change has committed, with
 * the email and phone the account had before. Its reset links are gone by then too, so the pause
 * between two of them ends as well. The change is already saved, so a Redis failure is
 * only logged; the codes then end by themselves within ten minutes.
 */
export async function deletePendingCodes(
  fastify: Pick<FastifyInstance, 'redis' | 'log'>,
  account: CodeOwner,
  alsoRemove: string[] = []
): Promise<void> {
  const keys = [...alsoRemove, `identifier-change:${account.id}:email`, `identifier-change:${account.id}:phone`];
  if (account.phone) keys.push(`otp:${normalisePhone(account.phone)}`);
  if (account.email) {
    keys.push(`auth:admin:login-otp:${hashEmail(account.email)}`, resetLinkPauseKey(account.email));
  }
  try {
    await fastify.redis.del(...keys);
  } catch (err) {
    fastify.log.error({ err, userId: account.id }, 'Could not remove the unused codes of an account after it changed');
  }
}
