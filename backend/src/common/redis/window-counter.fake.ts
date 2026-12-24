type CounterRedis = {
  incr: (key: string) => Promise<unknown>;
  expire: (key: string, seconds: number, mode: 'NX') => Promise<unknown>;
};

/** `redis.multi()` for tests: runs the stand-in's own `incr` and `expire` one after the other. */
export function fakeCounterMulti(standIn: object) {
  const redis = standIn as CounterRedis;
  const commands: Array<() => Promise<unknown>> = [];
  const multi = {
    incr(key: string) {
      commands.push(() => redis.incr(key));
      return multi;
    },
    expire(key: string, seconds: number, mode: 'NX') {
      commands.push(() => redis.expire(key, seconds, mode));
      return multi;
    },
    async exec(): Promise<Array<[null, unknown]>> {
      const results: Array<[null, unknown]> = [];
      for (const command of commands) results.push([null, await command()]);
      return results;
    }
  };
  return multi;
}
