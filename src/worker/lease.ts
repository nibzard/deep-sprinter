import { CancelledTask, FailedTask, type TaskContext } from 'absurd-sdk';

/** The refusal of `absurd.extend_claim` for a run that does not run: it sleeps, or it ended. */
const ASLEEP = /is not currently running in queue/;

/**
 * Sends the heartbeat of a handler while the handler works (T005: `ctx.heartbeat()` in each long handler). Without
 * the heartbeat, a claim ends after the lease and Absurd gives the task to another worker.
 *
 * The heartbeat of Absurd 0.5.1 checks the state of the run and not the worker that holds the claim. It refuses a
 * cancelled run and a failed run. The lease keeps that refusal: the handler ends then and it writes no outcome.
 *
 * A run that sleeps has no claim. A wait of the handler puts the run to sleep and ends the invocation. A heartbeat
 * that meets the sleeping run ends the lease, and it writes no warning.
 */
export class Lease {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private beating: Promise<void> | null = null;
  private stopped = true;
  private lost: CancelledTask | FailedTask | null = null;
  private readonly onLoss: (() => void)[] = [];

  constructor(
    private readonly ctx: TaskContext,
    private readonly intervalMs: number,
    private readonly warn: (message: string) => void,
  ) {}

  /** Registers a call that runs when the lease is lost, for example a call that cancels the provider calls. */
  onCancel(call: () => void): void {
    // The lease can end while the handler waits for a lock of the database, before it registers the call.
    if (this.lost !== null) {
      call();
      return;
    }
    this.onLoss.push(call);
  }

  /**
   * Sends one heartbeat and then one in each interval. The first heartbeat proves that the handler still has its
   * claim before it does its work: a handler that waited for a lock of the database can have lost its claim there.
   * It throws the error of Absurd when the claim ended.
   */
  async start(): Promise<void> {
    this.stopped = false;
    this.timer = null;
    await this.beat();
    this.assertAlive();
  }

  /** Stops the heartbeats and waits for the heartbeat that runs. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    if (this.beating !== null) await this.beating;
    this.timer = null;
    this.beating = null;
  }

  /** Throws the error of Absurd when the handler lost its claim. The caller gives that error to Absurd. */
  assertAlive(): void {
    if (this.lost !== null) throw this.lost;
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.beating = this.beat().finally(() => {
        this.beating = null;
      });
    }, this.intervalMs);
    // The timer must not keep the process alive at the end.
    this.timer.unref?.();
  }

  /** One heartbeat. A timer calls it, or `start` calls it before the work of the handler. */
  private async beat(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.ctx.heartbeat();
    } catch (error) {
      if (error instanceof CancelledTask || error instanceof FailedTask) {
        // The task was cancelled, or the claim ended and Absurd gave the task to another worker.
        this.stopped = true;
        this.lost = error;
        for (const call of this.onLoss) call();
        return;
      }
      // The run sleeps or ended. No heartbeat of this invocation can succeed after that, and the invocation ends.
      if (error instanceof Error && ASLEEP.test(error.message)) return;
      // The database did not answer. The next call of the context of the handler tells whether the claim ended.
      this.warn(`The heartbeat of a handler did not reach the database: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.schedule();
  }
}
