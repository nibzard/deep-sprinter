/**
 * SSE stream client with Last-Event-ID / explicit cursor replay (spec.md §8.2, §10.2).
 * Reconciles incremental findings and report deltas onto local view state.
 */
export interface StreamSubscriptionOptions {
  runId: string;
  afterSeq?: number;
}
