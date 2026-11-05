/**
 * evicted-stats.ts — numbers of evicted agents a tombstone cannot carry.
 *
 * The `/agents` headline is a SESSION total: live records + tombstones. Most
 * evictions leave a tombstone, and the headline sums those directly, so nothing
 * has to be accumulated for them. Two kinds of departure do not, and without a
 * place to keep their numbers the total would shrink as the session goes on:
 *
 *   - an agent whose session was only in memory — there is no conversation to
 *     reopen, so `AgentManager.tombstone()` keeps nothing;
 *   - an agent pushed out by `MAX_TOMBSTONES`, folded by `trimTombstones()` as
 *     it leaves the index.
 *
 * Session-scoped on purpose: `resetEvictedStats()` runs on `session_start`, so
 * `/new` starts from zero while `/resume` counts the agents it restores from
 * the session file. Nothing here survives the process.
 */

import { addUsage, type LifetimeUsage } from "./usage.js";

/**
 * Aggregate of everything the store counts. Same shape as the fields folded
 * from a departing record, so `accumulateEvictedStats` takes one: `runs` is 1
 * for a single record.
 */
export interface EvictedStats {
  lifetimeUsage: LifetimeUsage;
  toolUses: number;
  durationMs: number;
  runs: number;
}

/** Module-level accumulator: the current session's tombstone-less departures. */
const evicted: EvictedStats = {
  lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
  toolUses: 0,
  durationMs: 0,
  runs: 0,
};

/** Fold a departing record's stats into the store. */
export function accumulateEvictedStats(stats: EvictedStats): void {
  addUsage(evicted.lifetimeUsage, stats.lifetimeUsage);
  evicted.toolUses += stats.toolUses;
  evicted.durationMs += stats.durationMs;
  evicted.runs += stats.runs;
}

/** Snapshot of the store; callers cannot mutate it. */
export function getEvictedStats(): EvictedStats {
  return { ...evicted, lifetimeUsage: { ...evicted.lifetimeUsage } };
}

/** Zero the store — session boundaries, and tests. */
export function resetEvictedStats(): void {
  evicted.lifetimeUsage = { input: 0, output: 0, cacheWrite: 0 };
  evicted.toolUses = 0;
  evicted.durationMs = 0;
  evicted.runs = 0;
}
