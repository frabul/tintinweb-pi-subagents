/** agents-menu-title.test.ts — the /agents menu session-total headline. */

import { afterEach, describe, expect, it } from "vitest";
import { accumulateEvictedStats, resetEvictedStats } from "../src/evicted-stats.js";
import { agentsMenuTitle } from "../src/index.js";

describe("agentsMenuTitle", () => {
  afterEach(resetEvictedStats);

  it("is a plain title when nothing has run", () => {
    expect(agentsMenuTitle([])).toBe("Agents");
    expect(agentsMenuTitle([{ lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 }, toolUses: 0 }])).toBe("Agents");
  });

  it("counts live records as the session total", () => {
    const title = agentsMenuTitle([
      { lifetimeUsage: { input: 100, output: 200, cacheWrite: 50 }, toolUses: 3 },
    ]);
    // Weighted 3*200+100+50=750, plus 1 run (no timing)
    expect(title).toContain("Session total: 750 token");
    expect(title).toContain("󱁤 3");
    expect(title).toContain("1 run");
    expect(title).not.toContain("All-time");
  });

  it("counts evicted agents from their tombstones", () => {
    const title = agentsMenuTitle([], [
      {
        id: "a1",
        lifetimeUsage: { input: 1_000, output: 2_000, cacheWrite: 100, cacheRead: 500, cost: 0.0042 },
        toolUses: 5,
        startedAt: 1_000,
        completedAt: 121_000,
      },
    ]);
    // Weighted: 3 × 2000 + 1000 + 0.2 × 500 + 100 = 7200.
    expect(title).toContain("Session total: 7.2k token · ~$0.0042 · 󱁤 5 · 1 run · 120.0s");
  });

  it("adds live and evicted agents into one total", () => {
    const title = agentsMenuTitle(
      [{ lifetimeUsage: { input: 100, output: 200, cacheWrite: 50, cost: 0.001 }, toolUses: 2 }],
      [{ id: "a1", lifetimeUsage: { input: 10, output: 20, cacheWrite: 5 }, toolUses: 1, startedAt: 0, completedAt: 1_000 }],
    );
    // Tokens 750+75=825, cost 0.001, tools 2+1=3, runs 1+1=2, duration 1.0s
    expect(title).toContain("Session total:");
    expect(title).toContain("825 token");
    expect(title).toContain("󱁤 3");
    expect(title).toContain("2 runs");
    expect(title).toContain("1.0s");
  });

  it("does not count a tombstone whose id is still live", () => {
    const title = agentsMenuTitle(
      [{ id: "a1", lifetimeUsage: { input: 100, output: 0, cacheWrite: 0 }, toolUses: 1 }],
      [{ id: "a1", lifetimeUsage: { input: 100, output: 0, cacheWrite: 0 }, toolUses: 1, startedAt: 0, completedAt: 1_000 }],
    );
    expect(title).toContain("100 token");
    expect(title).toContain("󱁤 1");
    expect(title).toContain("1 run");
  });

  it("counts departures that left no tombstone behind", () => {
    accumulateEvictedStats({
      lifetimeUsage: { input: 1_000, output: 2_000, cacheWrite: 100, cacheRead: 500, cost: 0.0042 },
      toolUses: 5,
      durationMs: 120_000,
      runs: 2,
    });
    const title = agentsMenuTitle([]);
    expect(title).toContain("Session total: 7.2k token · ~$0.0042 · 󱁤 5 · 2 runs · 120.0s");
  });

  it("live agents with timing contribute duration", () => {
    const now = Date.now();
    const title = agentsMenuTitle([
      { lifetimeUsage: { input: 100, output: 200, cacheWrite: 50 }, toolUses: 1, started: true, startedAt: now - 5_000, completedAt: now },
    ]);
    expect(title).toContain("Session total:");
    expect(title).toContain("5.0s");
    expect(title).toContain("1 run");
  });

  it("never-started queued agents contribute nothing", () => {
    const title = agentsMenuTitle([
      { lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 }, toolUses: 0, started: false },
    ]);
    expect(title).toBe("Agents");
  });
});
