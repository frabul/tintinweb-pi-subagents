/** evicted-stats.test.ts — the store for evictions that leave no tombstone. */

import { afterEach, describe, expect, it } from "vitest";
import { accumulateEvictedStats, getEvictedStats, resetEvictedStats } from "../src/evicted-stats.js";

describe("evicted store", () => {
  afterEach(resetEvictedStats);

  it("starts empty", () => {
    const s = getEvictedStats();
    expect(s).toEqual({
      lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
      toolUses: 0,
      durationMs: 0,
      runs: 0,
    });
  });

  it("folds usage, tool uses, duration and runs", () => {
    accumulateEvictedStats({
      lifetimeUsage: { input: 20, output: 5, cacheWrite: 2 },
      toolUses: 1,
      durationMs: 30_000,
      runs: 1,
    });
    const s = getEvictedStats();
    expect(s.lifetimeUsage).toEqual({ input: 20, output: 5, cacheWrite: 2 });
    expect(s.toolUses).toBe(1);
    expect(s.durationMs).toBe(30_000);
    expect(s.runs).toBe(1);
  });

  it("adds up across folds", () => {
    accumulateEvictedStats({ lifetimeUsage: { input: 10, output: 10, cacheWrite: 5 }, toolUses: 1, durationMs: 1_000, runs: 1 });
    accumulateEvictedStats({ lifetimeUsage: { input: 1, output: 1, cacheWrite: 1 }, toolUses: 2, durationMs: 2_000, runs: 1 });
    const s = getEvictedStats();
    expect(s.lifetimeUsage).toMatchObject({ input: 11, output: 11, cacheWrite: 6 });
    expect(s.toolUses).toBe(3);
    expect(s.durationMs).toBe(3_000);
    expect(s.runs).toBe(2);
  });

  it("hands out snapshots, not live state", () => {
    accumulateEvictedStats({ lifetimeUsage: { input: 1, output: 1, cacheWrite: 1 }, toolUses: 1, durationMs: 1, runs: 1 });
    const snapshot = getEvictedStats();
    snapshot.lifetimeUsage.input = 999;
    snapshot.runs = 999;
    expect(getEvictedStats().lifetimeUsage.input).toBe(1);
    expect(getEvictedStats().runs).toBe(1);
  });

  it("resets to empty", () => {
    accumulateEvictedStats({ lifetimeUsage: { input: 1, output: 1, cacheWrite: 1 }, toolUses: 1, durationMs: 1, runs: 1 });
    resetEvictedStats();
    expect(getEvictedStats()).toEqual({
      lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
      toolUses: 0,
      durationMs: 0,
      runs: 0,
    });
  });
});
