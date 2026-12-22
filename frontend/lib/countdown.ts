/**
 * Seconds-left ticker for one target time. `start` replaces the running timer, so asking
 * for a new code never leaves two of them counting the same number down twice as fast.
 * The value is derived from the clock on each tick, so a throttled background tab
 * catches up instead of running late.
 */
export interface Countdown {
  /** Reports the remaining seconds now, then every second until 0. */
  start: (targetMs: number) => void;
  stop: () => void;
}

export function createCountdown(onTick: (secondsLeft: number) => void): Countdown {
  let timer: ReturnType<typeof setInterval> | null = null;

  const stop = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };

  return {
    stop,
    start(targetMs) {
      stop();
      const tick = () => {
        const secondsLeft = Math.max(0, Math.ceil((targetMs - Date.now()) / 1000)) || 0;
        onTick(secondsLeft);
        if (secondsLeft === 0) stop();
      };
      timer = setInterval(tick, 1000);
      tick();
    },
  };
}
