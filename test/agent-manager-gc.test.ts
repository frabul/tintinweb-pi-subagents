// The 10-minute record GC (AgentManager.cleanup) has never run in a test: the
// main agent-manager suite uses real timers throughout, and nothing calls the
// private method. Its two guards are load-bearing in opposite directions —
// inverting the cutoff disposes results the LLM hasn't read yet, and dropping
// the running/queued skip disposes a LIVE agent's session mid-run.
//
// It lives in its own file because vi.useFakeTimers() has to be installed
// BEFORE `new AgentManager()` (the constructor starts the interval), and fake
// timers are hostile to the promise-settling style of the main suite.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";
import { getEvictedStats, resetEvictedStats } from "../src/evicted-stats.js";
import { addUsage } from "../src/usage.js";

vi.mock("../src/agent-runner.js", () => ({
  runAgent: vi.fn(),
  resumeAgent: vi.fn(),
}));

vi.mock("../src/worktree.js", () => ({
  createWorktree: vi.fn(),
  cleanupWorktree: vi.fn(() => ({ hasChanges: false })),
  pruneWorktrees: vi.fn(),
  isWorktreeIsolationEnabled: vi.fn(() => true),
}));

import { runAgent } from "../src/agent-runner.js";

const mockPi = {} as any;
const mockCtx = { cwd: "/tmp" } as any;

const TEN_MINUTES = 10 * 60_000;
const TICK = 60_000;

describe("AgentManager — record GC", () => {
  let manager: AgentManager;

  beforeEach(() => {
    // The evicted store is module-level — start each test from zero.
    resetEvictedStats();
    // Before construction: the cleanup interval is started in the constructor.
    vi.useFakeTimers();
  });

  afterEach(() => {
    manager?.dispose();
    vi.useRealTimers();
  });

  /** Spawn a background agent and settle it, returning its id and record. */
  async function settled(prompt: string) {
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "done",
      session: { dispose: vi.fn() } as any,
      aborted: false,
      steered: false,
    } as any);
    manager ??= new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "X", prompt, { description: prompt, isBackground: true });
    await manager.getRecord(id)!.promise;
    return { id, record: manager.getRecord(id)! };
  }

  it("keeps a record that completed inside the retention window", async () => {
    manager = new AgentManager();
    const { id, record } = await settled("recent");
    // Age at sweep time is (TEN_MINUTES - 2*TICK) + TICK — just inside the window.
    // Advancing the timers moves Date.now() too, so the margin has to outlast it.
    record.completedAt = Date.now() - (TEN_MINUTES - 2 * TICK);

    await vi.advanceTimersByTimeAsync(TICK);

    expect(manager.getRecord(id)).toBeDefined();
  });

  it("evicts a record that completed before the cutoff and disposes its session", async () => {
    manager = new AgentManager();
    const { id, record } = await settled("stale");
    const dispose = vi.fn();
    record.session = { dispose } as any;
    record.completedAt = Date.now() - (TEN_MINUTES + 30_000);

    await vi.advanceTimersByTimeAsync(TICK);

    expect(manager.getRecord(id)).toBeUndefined();
    expect(manager.listAgents().map(a => a.id)).not.toContain(id);
    expect(dispose).toHaveBeenCalled();
  });

  it("closes the evicted session's extension lifecycle before disposing it (#242)", async () => {
    // The reported crash, on its own path: this sweep is what fires ~10 min after a
    // subagent finishes. Disposing only invalidates the ExtensionRunner, so whatever
    // an extension armed in `session_start` stayed armed — and its next tick threw
    // `assertActive()` from a bare timer callback, killing interactive pi.
    manager = new AgentManager();
    const { id, record } = await settled("stale");
    const emit = vi.fn(async () => {});
    const dispose = vi.fn();
    record.session = {
      dispose,
      extensionRunner: { hasHandlers: (event: string) => event === "session_shutdown", emit },
    } as any;
    record.completedAt = Date.now() - (TEN_MINUTES + 30_000);

    await vi.advanceTimersByTimeAsync(TICK);

    expect(manager.getRecord(id)).toBeUndefined();
    expect(emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
    // After dispose() the runner is invalidated and every ctx getter throws, so an
    // emit that landed afterwards would be worse than none.
    expect(emit.mock.invocationCallOrder[0]).toBeLessThan(dispose.mock.invocationCallOrder[0]);
  });

  it("never evicts a running agent, however old its timestamp looks", async () => {
    // A live agent's session being disposed mid-run is the worst failure this
    // guard prevents, and `completedAt` on a running record is meaningless.
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "X", "live", { description: "live", isBackground: true });
    const record = manager.getRecord(id)!;
    expect(record.status).toBe("running");
    record.completedAt = Date.now() - 10 * TEN_MINUTES;
    const dispose = vi.fn();
    record.session = { dispose } as any;

    await vi.advanceTimersByTimeAsync(TICK * 5);

    expect(manager.getRecord(id)).toBeDefined();
    expect(dispose).not.toHaveBeenCalled();
  });

  it("never evicts a queued agent", async () => {
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
    manager = new AgentManager(undefined, 1);
    manager.spawn(mockPi, mockCtx, "X", "holder", { description: "holder", isBackground: true });
    const queuedId = manager.spawn(mockPi, mockCtx, "X", "waiter", { description: "waiter", isBackground: true });
    const queued = manager.getRecord(queuedId)!;
    expect(queued.status).toBe("queued");
    queued.completedAt = Date.now() - 10 * TEN_MINUTES;

    await vi.advanceTimersByTimeAsync(TICK * 5);

    expect(manager.getRecord(queuedId)?.status).toBe("queued");
  });

  it("sweeps repeatedly, not just once", async () => {
    // The interval must keep firing: a record that ages past the cutoff on a
    // later tick has to be collected too.
    manager = new AgentManager();
    const { id, record } = await settled("ages-out");
    record.completedAt = Date.now() - (TEN_MINUTES - 3 * TICK);

    await vi.advanceTimersByTimeAsync(TICK);
    expect(manager.getRecord(id)).toBeDefined(); // still inside the window

    await vi.advanceTimersByTimeAsync(TICK * 4);
    expect(manager.getRecord(id)).toBeUndefined(); // aged out on a later tick
  });

  it("keeps an evicted record's stats when it leaves no tombstone", async () => {
    manager = new AgentManager();
    const { id, record } = await settled("stale");
    record.toolUses = 7;
    record.lifetimeUsage = { input: 100, output: 50, cacheWrite: 10, cacheRead: 200, cost: 0.002 };
    // Own spend, in this case identical to `lifetimeUsage`: a top-level agent
    // with no descendants has nothing propagated into its record.
    record.ownLifetimeUsage = { input: 100, output: 50, cacheWrite: 10, cacheRead: 200, cost: 0.002 };
    // A real timeline: started 1 min before the cutoff, ran 30s, finished 30s
    // before the cutoff — evictable now, with a positive, known duration.
    record.startedAt = Date.now() - (TEN_MINUTES + 60_000);
    record.completedAt = record.startedAt + 30_000;

    await vi.advanceTimersByTimeAsync(TICK);

    expect(manager.getRecord(id)).toBeUndefined();
    const stats = getEvictedStats();
    expect(stats.runs).toBe(1);
    expect(stats.toolUses).toBe(7);
    expect(stats.lifetimeUsage).toMatchObject({ input: 100, output: 50, cacheWrite: 10, cacheRead: 200, cost: 0.002 });
    expect(stats.durationMs).toBe(30_000);
  });

  it("carries no stats across a session boundary", async () => {
    // `clearCompleted` runs from `session_start` / `session_before_switch`: the
    // record belongs to a session that is over, and the menu headline counts
    // the current one, so nothing may be folded on the way out.
    manager = new AgentManager();
    const { record } = await settled("swept");
    record.toolUses = 3;

    manager.clearCompleted();

    expect(manager.listAgents()).toHaveLength(0);
    expect(getEvictedStats().runs).toBe(0);
    expect(getEvictedStats().toolUses).toBe(0);
  });

  it("counts a nested child's spend exactly once when parent and child are both evicted", async () => {
    // nested-tools.ts books a hidden child's usage into every ancestor's
    // `lifetimeUsage` so the top-level record shows the whole branch to the
    // human. If removeRecord folded that field, a child evicted alongside its
    // parent would be counted twice in the evicted store — once as the
    // child's own fold, once inside the parent's. The fold reads
    // `ownLifetimeUsage` (the record's own `message_end` deltas) instead, so
    // every record contributes exactly itself.
    manager = new AgentManager();
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts: any) => {
      opts.onAssistantUsage?.({ input: 100, output: 50, cacheWrite: 5, cost: 0.002 });
      return { responseText: "done", session: { dispose: vi.fn() } as any, aborted: false, steered: false } as any;
    });

    const parentId = manager.spawn(mockPi, mockCtx, "X", "parent", { description: "parent", isBackground: true });
    const parent = manager.getRecord(parentId)!;
    await parent.promise;
    expect(parent.ownLifetimeUsage).toEqual({ input: 100, output: 50, cacheWrite: 5, cost: 0.002 });

    const childId = manager.spawn(mockPi, mockCtx, "X", "child", {
      description: "child",
      isBackground: true,
      parentAgentId: parentId,
      // Exactly what nested-tools.ts passes for a nested spawn: every child
      // usage event is also booked into the parent's (user-facing) record.
      onAssistantUsage: (usage: any) => { addUsage(manager.getRecord(parentId)!.lifetimeUsage, usage); },
    } as any);
    await manager.getRecord(childId)!.promise;

    // The parent now carries its own spend plus the child's — the shape the
    // session/UI surfaces rely on.
    expect(parent.lifetimeUsage).toEqual({ input: 200, output: 100, cacheWrite: 10, cost: 0.004 });
    expect(manager.getRecord(childId)!.ownLifetimeUsage).toEqual({ input: 100, output: 50, cacheWrite: 5, cost: 0.002 });

    // Both evictable in the same sweep.
    const stale = Date.now() - (TEN_MINUTES + 30_000);
    manager.getRecord(parentId)!.completedAt = stale;
    manager.getRecord(childId)!.completedAt = stale;

    await vi.advanceTimersByTimeAsync(TICK);

    expect(manager.getRecord(parentId)).toBeUndefined();
    expect(manager.getRecord(childId)).toBeUndefined();
    const stats = getEvictedStats();
    expect(stats.runs).toBe(2);
    // Each agent's own spend once: 100/50/5 (parent) + 100/50/5 (child).
    // Folding `lifetimeUsage` instead would have produced 300/150/15 — the
    // child's spend in both records.
    expect(stats.lifetimeUsage).toEqual({ input: 200, output: 100, cacheWrite: 10, cost: 0.004 });
  });

  it("counts a started run that produced zero tokens", async () => {
    // A run that began executing but never emitted usage is still a run: the
    // all-time store counts its run and duration, with zero usage/tool uses.
    manager = new AgentManager();
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "silent",
      session: { dispose: vi.fn() } as any,
      aborted: false,
      steered: false,
    } as any);
    const id = manager.spawn(mockPi, mockCtx, "X", "silent", { description: "silent", isBackground: true });
    const record = manager.getRecord(id)!;
    await record.promise;
    expect(record.started).toBe(true);
    record.startedAt = Date.now() - (TEN_MINUTES + 60_000);
    record.completedAt = record.startedAt + 15_000;

    await vi.advanceTimersByTimeAsync(TICK);

    expect(manager.getRecord(id)).toBeUndefined();
    const stats = getEvictedStats();
    expect(stats.runs).toBe(1);
    expect(stats.durationMs).toBe(15_000);
    expect(stats.lifetimeUsage).toEqual({ input: 0, output: 0, cacheWrite: 0 });
  });

  it("does not fold a queued abort: a never-started record counts no run or duration", async () => {
    manager = new AgentManager(undefined, 1); // one slot: the second spawn queues
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {})); // holder never settles
    manager.spawn(mockPi, mockCtx, "X", "holder", { description: "holder", isBackground: true });
    const waiterId = manager.spawn(mockPi, mockCtx, "X", "waiter", { description: "waiter", isBackground: true });
    const waiter = manager.getRecord(waiterId)!;
    expect(waiter.status).toBe("queued");

    manager.abort(waiterId);
    expect(waiter.status).toBe("stopped");
    expect(waiter.started).toBe(false);
    waiter.completedAt = Date.now() - (TEN_MINUTES + 30_000);

    await vi.advanceTimersByTimeAsync(TICK);

    expect(manager.getRecord(waiterId)).toBeUndefined();
    const stats = getEvictedStats();
    expect(stats.runs).toBe(0);
    expect(stats.durationMs).toBe(0);
    expect(stats.lifetimeUsage).toEqual({ input: 0, output: 0, cacheWrite: 0 });
  });

  it("does not fold an already-aborted queued spawn", async () => {
    // armQueuedAbort marks a spawn given an already-aborted signal as stopped
    // and never enqueues it — the record never executes, so it must not count.
    manager = new AgentManager(undefined, 1);
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
    manager.spawn(mockPi, mockCtx, "X", "holder", { description: "holder", isBackground: true });

    const signal = new AbortController();
    signal.abort();
    const id = manager.spawn(mockPi, mockCtx, "X", "cancelled", {
      description: "cancelled",
      isBackground: true,
      signal: signal.signal,
    } as any);
    const record = manager.getRecord(id)!;
    expect(record.status).toBe("stopped");
    expect(record.started).toBe(false);
    record.completedAt = Date.now() - (TEN_MINUTES + 30_000);

    await vi.advanceTimersByTimeAsync(TICK);

    expect(manager.getRecord(id)).toBeUndefined();
    const stats = getEvictedStats();
    expect(stats.runs).toBe(0);
    expect(stats.durationMs).toBe(0);
  });

  it("does not fold a queued spawn whose startup failed", async () => {
    // Isolation startup runs after the queue drain: the failure lands on the
    // record (status "error", no run promise) instead of the spawn call.
    // `started` stays false, so the evicted record counts nothing.
    manager = new AgentManager(undefined, 1);
    // Holder occupies the only slot, so the worktree-isolated spawn queues…
    let settleHolder!: (value: any) => void;
    vi.mocked(runAgent).mockImplementation(() => new Promise(resolve => { settleHolder = resolve; }));
    const holderId = manager.spawn(mockPi, mockCtx, "X", "holder", { description: "holder", isBackground: true });
    const victimId = manager.spawn(mockPi, mockCtx, "X", "victim", {
      description: "victim",
      isBackground: true,
      isolation: "worktree",
    } as any);
    const victim = manager.getRecord(victimId)!;
    expect(victim.status).toBe("queued");

    // …and when the holder settles, the drain starts it, where the mocked
    // createWorktree (undefined) fails startup.
    settleHolder({
      responseText: "holder done",
      session: { dispose: vi.fn() } as any,
      aborted: false,
      steered: false,
    } as any);
    await manager.getRecord(holderId)!.promise;
    // Drain and startup failure complete in the microtask queue.
    await vi.advanceTimersByTimeAsync(0);

    expect(victim.status).toBe("error");
    expect(victim.promise).toBeUndefined();
    expect(victim.started).toBe(false);
    victim.completedAt = Date.now() - (TEN_MINUTES + 30_000);

    await vi.advanceTimersByTimeAsync(TICK);

    expect(manager.getRecord(victimId)).toBeUndefined();
    const stats = getEvictedStats();
    expect(stats.runs).toBe(0);
    expect(stats.durationMs).toBe(0);
  });
});

// Eviction is exactly the moment a handle would otherwise stop working. These
// cover what outlives it: enough to find the agent's session on disk and
// reopen the conversation, and the name held so nothing else claims it.
describe("AgentManager — tombstones outliving the GC", () => {
  let manager: AgentManager;

  beforeEach(() => {
    resetEvictedStats();
    vi.useFakeTimers();
  });
  afterEach(() => {
    manager?.dispose();
    vi.useRealTimers();
  });

  /** Spawn, settle, and age past the cutoff so the next tick evicts it. */
  async function evictable(type: string, prompt: string, sessionFile?: string) {
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "done",
      session: { dispose: vi.fn() } as any,
      aborted: false,
      steered: false,
    } as any);
    manager ??= new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, type, prompt, { description: prompt, isBackground: true });
    const record = manager.getRecord(id)!;
    await record.promise;
    record.sessionFile = sessionFile;
    record.completedAt = Date.now() - (TEN_MINUTES + 30_000);
    return { id, record };
  }

  it("keeps an evicted agent reachable by name when its session is on disk", async () => {
    manager = new AgentManager();
    await evictable("Explore", "audit the RPC path", "/sessions/explore.jsonl");

    await vi.advanceTimersByTimeAsync(TICK);

    const resolved = manager.resolveMention("explore");
    expect(resolved?.kind).toBe("tombstone");
    expect(resolved).toMatchObject({
      entry: { handle: "explore", type: "Explore", description: "audit the RPC path", sessionFile: "/sessions/explore.jsonl" },
    });
  });

  it("leaves nothing behind when the session was only ever in memory", async () => {
    // Without a file there is no conversation to reopen, so promising a resume
    // would be a lie — the mention has to fall through to starting a new agent.
    manager = new AgentManager();
    const { record } = await evictable("Explore", "ephemeral", undefined);
    record.toolUses = 4;
    record.startedAt = record.completedAt! - 30_000;

    await vi.advanceTimersByTimeAsync(TICK);

    expect(manager.resolveMention("explore")).toBeUndefined();
    expect(manager.listTombstones()).toHaveLength(0);
    // No tombstone means nothing for the headline to sum, so the eviction folds
    // its numbers instead — the total must not shrink just because the agent
    // left no conversation behind.
    expect(getEvictedStats()).toMatchObject({ runs: 1, toolUses: 4, durationMs: 30_000 });
  });

  it("lets the tombstone carry the stats of an eviction it kept", async () => {
    // One agent, one set of numbers: the tombstone is summed by the headline, so
    // folding it too would double it.
    manager = new AgentManager();
    const { record } = await evictable("Explore", "kept", "/sessions/kept.jsonl");
    record.toolUses = 4;

    await vi.advanceTimersByTimeAsync(TICK);

    expect(manager.listTombstones()).toHaveLength(1);
    expect(manager.listTombstones()[0]).toMatchObject({ toolUses: 4, status: "completed" });
    expect(getEvictedStats().runs).toBe(0);
    expect(getEvictedStats().toolUses).toBe(0);
  });

  it("holds the evicted handle so a later agent of the same type can't shadow it", async () => {
    manager = new AgentManager();
    await evictable("Explore", "first", "/sessions/first.jsonl");
    await vi.advanceTimersByTimeAsync(TICK);

    const id = manager.spawn(mockPi, mockCtx, "Explore", "second", { description: "second", isBackground: true });

    expect(manager.getRecord(id)!.handle).toBe("explore-2");
    // ...and `@explore` still means the conversation you can resume.
    expect(manager.resolveMention("explore")?.kind).toBe("tombstone");
  });

  it("prefers a live agent over a tombstone holding the same name", async () => {
    manager = new AgentManager();
    await evictable("Explore", "old", "/sessions/old.jsonl");
    await vi.advanceTimersByTimeAsync(TICK);
    // Give the live agent the tombstone's name directly: the collision this
    // guards against is resolution order, not allocation.
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
    const id = manager.spawn(mockPi, mockCtx, "Explore", "live", { description: "live", isBackground: true });
    manager.getRecord(id)!.handle = "explore";

    const resolved = manager.resolveMention("explore");
    expect(resolved?.kind).toBe("live");
    expect(resolved).toMatchObject({ record: { id } });
  });

  it("drops the oldest once the cap is reached, keeping the most recent", async () => {
    manager = new AgentManager();
    for (let i = 0; i < 101; i++) {
      const { record } = await evictable("Explore", `run-${i}`, `/sessions/${i}.jsonl`);
      // Distinct ages so "oldest" is well defined; run-0 is the oldest. Set on
      // the record we just made — under fake timers every startedAt is equal,
      // so listAgents() has no meaningful order to index into.
      record.completedAt = Date.now() - (TEN_MINUTES + 101_000 - i * 1000);
    }
    await vi.advanceTimersByTimeAsync(TICK);

    expect(manager.listTombstones()).toHaveLength(100);
    expect(manager.resolveMention("explore")).toBeUndefined(); // run-0's handle
    expect(manager.resolveMention("explore-101")?.kind).toBe("tombstone");
    // The one the cap pushed out is still this session's work: it folds into
    // the store rather than vanishing from the headline.
    expect(getEvictedStats().runs).toBe(1);
  });

  it("hands a reclaimed name straight back, numbering nothing", async () => {
    // The resume path's whole contract: `handleBase(type)` cannot reproduce a
    // numbered handle, so the spawn takes the tombstone's names verbatim.
    manager = new AgentManager();
    await evictable("Explore", "first", "/sessions/first.jsonl");
    manager.spawn(mockPi, mockCtx, "Explore", "second", { description: "second", isBackground: true });
    await vi.advanceTimersByTimeAsync(TICK);

    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
    const id = manager.spawn(mockPi, mockCtx, "Explore", "resumed", {
      description: "first",
      isBackground: true,
      reclaim: { handle: "explore", alias: "auth-audit" },
    } as any);

    expect(manager.getRecord(id)).toMatchObject({ handle: "explore", alias: "auth-audit" });
  });

  it("ignores a reclaim on a nested child, which has no name to hold", async () => {
    manager = new AgentManager();
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
    const id = manager.spawn(mockPi, mockCtx, "Explore", "child", {
      description: "child",
      parentAgentId: "parent-id",
      reclaim: { handle: "explore", alias: "auth-audit" },
    } as any);

    expect(manager.getRecord(id)).toMatchObject({ handle: undefined, alias: undefined });
  });

  it("stops answering a name once its tombstone is dropped", async () => {
    manager = new AgentManager();
    await evictable("Explore", "done", "/sessions/done.jsonl");
    await vi.advanceTimersByTimeAsync(TICK);
    expect(manager.resolveMention("explore")?.kind).toBe("tombstone");

    manager.dropTombstone("explore");

    expect(manager.resolveMention("explore")).toBeUndefined();
    expect(manager.listTombstones()).toHaveLength(0);
  });

  it("frees a dropped name for the next agent of that type", async () => {
    // Otherwise a resumed agent's own handle stays reserved by the corpse and
    // every later spawn climbs: explore-2, explore-3, …
    manager = new AgentManager();
    await evictable("Explore", "done", "/sessions/done.jsonl");
    await vi.advanceTimersByTimeAsync(TICK);
    manager.dropTombstone("explore");

    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
    const id = manager.spawn(mockPi, mockCtx, "Explore", "next", { description: "next", isBackground: true });

    expect(manager.getRecord(id)!.handle).toBe("explore");
  });

  it("forgets every name when the session ends", async () => {
    // A handle from a conversation the user has left must not resolve, or
    // `@explore` reaches an agent they have no memory of starting.
    manager = new AgentManager();
    await evictable("Explore", "prior session", "/sessions/prior.jsonl");
    await vi.advanceTimersByTimeAsync(TICK);
    expect(manager.listTombstones()).toHaveLength(1);

    manager.clearCompleted(true);

    expect(manager.listTombstones()).toHaveLength(0);
    expect(manager.resolveMention("explore")).toBeUndefined();
  });
});
