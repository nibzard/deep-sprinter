/**
 * Client-side idempotent reducer for RunSnapshot + RunEvent streams (spec.md §8.2, §10.2).
 * Enforces card versioning, scroll-preserving verification updates, and terminal states.
 */
export type ResearchViewPhase = 'idle' | 'live' | 'report' | 'failed' | 'cancelled';
