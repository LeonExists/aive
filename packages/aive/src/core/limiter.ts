/** Concurrency limiter shared by frame rendering and the render pipeline. */

/** Runs at most `n` tasks at a time (FIFO). */
export type Limiter = <T>(task: () => Promise<T>) => Promise<T>;

/** A {@link Limiter} for `n` concurrent tasks. */
export function limiter(n: number): Limiter {
  let running = 0;
  const queue: Array<() => void> = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (running >= n) await new Promise<void>((resolve) => queue.push(resolve));
    running++;
    try {
      return await task();
    } finally {
      running--;
      queue.shift()?.();
    }
  };
}
