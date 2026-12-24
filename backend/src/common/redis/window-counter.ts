import type { Redis } from 'ioredis';

/**
 * Adds one to a counter that ends `windowSeconds` after its first count, and returns the count.
 * Redis runs both commands together, so a crash cannot leave a counter that never ends. NX keeps
 * the end that was set first, and gives one to a counter that has none (Redis 7).
 */
export async function countInWindow(
  redis: Pick<Redis, 'multi'>,
  key: string,
  windowSeconds: number
): Promise<number> {
  const results = await redis.multi().incr(key).expire(key, windowSeconds, 'NX').exec();
  for (const [error] of results ?? []) {
    if (error) throw error;
  }
  const count = results?.[0]?.[1];
  if (typeof count !== 'number') {
    throw new Error('Redis did not answer a counter');
  }
  return count;
}

/**
 * Call it before refusing because a counter is full. Older versions could leave a counter without an
 * end, and one that is full is not counted any further, so nothing else would end it.
 */
export async function endFullCounter(
  redis: Pick<Redis, 'expire'>,
  key: string,
  windowSeconds: number
): Promise<void> {
  await redis.expire(key, windowSeconds, 'NX');
}
