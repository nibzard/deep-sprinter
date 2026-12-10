// ABOUTME: The limiter of the rate of one hosted provider: at most `limit` requests in each period of `windowMs`, in the order of the arrival.
// ABOUTME: A request holds no place after it goes, as a request of a hosted API needs no place. The gate of a local runtime is a different thing.

/** The client that sends a request. It has the signature of the client of the runtime. */
export type RateLimitedTransport = (endpoint: string, init: RequestInit) => Promise<Response>;

export interface RateLimiter {
  /** The most requests that go in one window. */
  readonly limit: number;
  /** The length of the window, in milliseconds. */
  readonly windowMs: number;
  /** The requests that went in the window that runs now. */
  sent(): number;
  /** The requests that wait now for a free place in a window. */
  waiting(): number;
  /** The client that waits for a free place in a window before it sends a request through `transport`. */
  wrap(transport: RateLimitedTransport): RateLimitedTransport;
}

/**
 * One request that waits for a place. It enters the queue once and stays in it until it goes or its signal aborts, so
 * the queue keeps the order of the arrival.
 */
interface Waiting {
  readonly signal: AbortSignal | null | undefined;
  /** Looks for a free place again, or waits until the place of the request is free. */
  readonly check: () => void;
  readonly onAbort: () => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Makes the limiter of the rate of one provider. A request goes at once when fewer than `limit` requests went in the
 * last `windowMs`, and no request waits. Else it waits, in the order of its arrival, until the request that holds its
 * place leaves the window. A request whose signal aborts while it waits fails with the reason of the signal. The limiter
 * counts the sends and not the ends of the answers. It knows the requests of its process only.
 */
export function createRateLimiter(limit: number, windowMs: number, now: () => number = Date.now): RateLimiter {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError(`The limit of a rate limiter must be an integer of 1 or more, not ${limit}.`);
  if (!Number.isInteger(windowMs) || windowMs < 1) throw new RangeError(`The window of a rate limiter must be an integer of 1 or more milliseconds, not ${windowMs}.`);
  /** The times of the sends that are in a window, from the oldest. */
  const sent: number[] = [];
  /** The requests that wait, from the first that arrived. */
  const queue: Waiting[] = [];

  /** Removes the sends that left the window at `time`. */
  function prune(time: number): void {
    while (sent.length > 0 && time - sent[0]! >= windowMs) sent.shift();
  }

  /** Takes the request out of the queue and ends its timer and its listener. */
  function leave(entry: Waiting): void {
    clearTimeout(entry.timer);
    entry.signal?.removeEventListener('abort', entry.onAbort);
    const index = queue.indexOf(entry);
    if (index >= 0) queue.splice(index, 1);
  }

  /**
   * The time at which the place of the request at `position` in the queue is free. The places that are free now go to
   * the requests ahead of it. It takes the next place that leaves the window: that of the send at `rank` in the window,
   * or a place that a request ahead of it takes now and frees one window later. A place frees again in each window.
   */
  function freeAt(time: number, position: number): number {
    const rank = position - (limit - sent.length);
    if (rank < 0) return time;
    const place = rank % limit;
    const freed = place < sent.length ? sent[place]! + windowMs : time + windowMs;
    return freed + windowMs * Math.floor(rank / limit);
  }

  async function acquire(signal: AbortSignal | null | undefined): Promise<void> {
    if (signal?.aborted) throw signal.reason;
    let time = now();
    prune(time);
    if (queue.length === 0 && sent.length < limit) {
      sent.push(time);
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const entry: Waiting = {
        signal,
        check: (): void => {
          clearTimeout(entry.timer);
          // The request went, or its signal aborted.
          if (!queue.includes(entry)) return;
          time = now();
          prune(time);
          // The first request of the queue goes when a place is free. The others wait for their turn.
          if (queue[0] === entry && sent.length < limit) {
            sent.push(time);
            leave(entry);
            resolve();
            return;
          }
          entry.timer = setTimeout(entry.check, Math.max(0, freeAt(time, queue.indexOf(entry)) - time));
        },
        onAbort: (): void => {
          leave(entry);
          // Each request behind it moves one place up, so each looks again for the time of its new place.
          for (const other of [...queue]) other.check();
          reject(signal?.reason);
        },
        timer: undefined,
      };
      queue.push(entry);
      signal?.addEventListener('abort', entry.onAbort, { once: true });
      // The signal can abort between the test at the start and the listener.
      if (signal?.aborted) entry.onAbort();
      else entry.check();
    });
  }

  return {
    limit,
    windowMs,
    sent: (): number => {
      prune(now());
      return sent.length;
    },
    waiting: (): number => queue.length,
    wrap(transport: RateLimitedTransport): RateLimitedTransport {
      return async (endpoint, init) => {
        await acquire(init.signal);
        return transport(endpoint, init);
      };
    },
  };
}
