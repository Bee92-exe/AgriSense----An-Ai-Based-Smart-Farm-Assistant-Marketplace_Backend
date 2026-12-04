import { describe, expect, it } from 'vitest';

import { singleFlight } from '../src/lib/singleFlight';

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/// Lets the start/finally chain settle.
const settle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

describe('singleFlight', () => {
  it('runs one task at a time and refuses a second start', async () => {
    const flight = singleFlight<string>();
    const first = deferred<string>();
    let calls = 0;

    expect(
      flight.start(() => {
        calls += 1;
        return first.promise;
      }),
    ).toBe(true);
    expect(flight.isRunning()).toBe(true);
    // The task itself begins on the next microtask, once the guard is set.
    await Promise.resolve();
    expect(calls).toBe(1);

    expect(
      flight.start(async () => {
        calls += 1;
        return 'second';
      }),
    ).toBe(false);
    expect(calls).toBe(1);

    first.resolve('done');
    await settle();
    expect(flight.isRunning()).toBe(false);
  });

  it('accepts a new run once the previous one settled', async () => {
    const flight = singleFlight<number>();
    flight.start(async () => 1);
    await settle();

    expect(flight.start(async () => 2)).toBe(true);
    await settle();
    expect(flight.isRunning()).toBe(false);
  });

  it('releases the guard when the task fails, without an unhandled rejection', async () => {
    const flight = singleFlight<void>();
    const failing = deferred<void>();

    expect(flight.start(() => failing.promise)).toBe(true);
    failing.reject(new Error('network down'));
    await settle();

    expect(flight.isRunning()).toBe(false);
    expect(flight.start(async () => undefined)).toBe(true);
  });
});
