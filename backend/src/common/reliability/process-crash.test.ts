import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CRASH_ALERT_WAIT_MS, createCrashHandler, SHUTDOWN_LIMIT_MS, withinShutdownLimit } from './process-crash';

describe('process crash', () => {
  let steps: string[];
  let lines: string[];
  let shuttingDown: boolean;
  const sendAlert = vi.fn(async (_template: string, _message: string): Promise<void> => undefined);

  const handler = () =>
    createCrashHandler({
      log: pino({}, { write: (line: string) => void lines.push(line) }),
      sendAlert,
      isShuttingDown: () => shuttingDown,
      shutdown: async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        steps.push('closed');
      },
      exit: (code) => void steps.push(`exit ${code}`)
    });

  beforeEach(() => {
    vi.useFakeTimers();
    steps = [];
    lines = [];
    shuttingDown = false;
    sendAlert.mockReset().mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      steps.push('alert sent');
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('writes the cause to the log and gets the alert out before it closes', async () => {
    const done = handler()('Unhandled promise rejection', 'ApiUnhandledRejection', new Error('nobody awaited this'));
    await vi.advanceTimersByTimeAsync(300);
    await done;
    expect(steps).toEqual(['alert sent', 'closed', 'exit 1']);
    expect(sendAlert).toHaveBeenCalledWith('ApiUnhandledRejection', 'nobody awaited this');
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ err: { message: 'nobody awaited this' } });
  });

  it('does not wait longer than 5 seconds for an alert that hangs', async () => {
    sendAlert.mockImplementation(() => new Promise(() => undefined));
    const done = handler()('Uncaught exception', 'ApiUncaughtException', new Error('x'));
    await vi.advanceTimersByTimeAsync(CRASH_ALERT_WAIT_MS - 1);
    expect(steps).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(steps).toEqual(['closed', 'exit 1']);
  });

  it('sends one alert for errors that come together, and logs each', async () => {
    const onCrash = handler();
    const both = Promise.all([onCrash('A', 'T', new Error('first')), onCrash('A', 'T', new Error('second'))]);
    await vi.advanceTimersByTimeAsync(300);
    await both;
    expect(sendAlert).toHaveBeenCalledTimes(1);
    expect(steps).toEqual(['alert sent', 'closed', 'exit 1']);
    expect(lines).toHaveLength(2);
  });

  it('only logs an error while the process is being stopped, as in a deploy, so running work is finished', async () => {
    shuttingDown = true;
    await handler()('A', 'T', new Error('Connection is closed.'));
    expect(sendAlert).not.toHaveBeenCalled();
    expect(steps).toEqual([]);
    expect(lines).toHaveLength(1);
  });

  it('ends 30 seconds after a crash although a running job never settles', async () => {
    const onCrash = createCrashHandler({
      log: pino({}, { write: () => undefined }),
      sendAlert: async () => undefined,
      isShuttingDown: () => false,
      shutdown: () => withinShutdownLimit(new Promise(() => undefined), pino({}, { write: (line) => void lines.push(line) })),
      exit: (code) => void steps.push(`exit ${code}`)
    });
    void onCrash('Uncaught exception', 'WorkerUncaughtException', new Error('thrown in a callback'));
    await vi.advanceTimersByTimeAsync(SHUTDOWN_LIMIT_MS - 1);
    expect(steps).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(steps).toEqual(['exit 1']);
    expect(lines).toHaveLength(1);
  });

  it('a stop that fails is logged and does not wait for the limit', async () => {
    await withinShutdownLimit(
      Promise.reject(new Error('close failed')),
      pino({}, { write: (line: string) => void lines.push(line) })
    );
    expect(lines[0]).toContain('close failed');
    expect(vi.getTimerCount()).toBe(0);
  });
});
