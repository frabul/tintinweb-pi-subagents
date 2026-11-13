/**
 * tombstone-restore.test.ts — the handle index survives a reload and `/resume`.
 *
 * Tombstones are process state; the conversations they point at are not. The
 * record entry the extension appends when an agent settles carries the handle
 * and the session file, so `@handle` and `resume` can be handed back after the
 * map is gone.
 *
 * Two layers are covered: `AgentManager.restoreTombstones()` reads the entries,
 * and the `session_start` wiring passes it the session's ACTIVE BRANCH — a
 * record written on a branch the user navigated away from must not come back.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { AgentManager, SUBAGENT_RECORD_ENTRY } from "../src/agent-manager.js";
import { resumeAgent, runAgent } from "../src/agent-runner.js";
import { accumulateEvictedStats, getEvictedStats } from "../src/evicted-stats.js";
import subagentsExtension, { agentsMenuTitle } from "../src/index.js";
import { ctx, flush, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

const manager = () => (globalThis as any)[Symbol.for("pi-subagents:manager")];
const agentIdOf = (result: any) => /Agent ID: (\S+)/.exec(textOf(result))![1];

/** A registry that can resolve the haiku model used by the replay tests. */
function modelCtx() {
  const model = { provider: "anthropic", id: "claude-haiku-4-5", name: "Claude Haiku 4.5" };
  return { model, ctx: ctx({ modelRegistry: { find: vi.fn(() => model), getAvailable: vi.fn(() => [model]) } }) };
}

let tmp: string;
const sessionFile = () => join(tmp, "child-session.jsonl");

beforeEach(() => {
  vi.mocked(runAgent).mockReset();
  vi.mocked(resumeAgent).mockReset();
  vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, options: any) => {
    const session = fakeSession();
    options.onSessionCreated?.(session);
    return { responseText: "done", session, aborted: false, steered: false } as any;
  });
  vi.mocked(resumeAgent).mockResolvedValue({ text: "resumed answer" } as any);
  tmp = mkdtempSync(join(tmpdir(), "pi-restore-"));
  writeFileSync(sessionFile(), "");
});

afterEach(() => {
  vi.clearAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

let entrySeq = 0;
/** A `subagents:record` entry, as pi stores it in the session file. */
function recordEntry(data: Record<string, unknown>, timestamp = "2026-01-01T00:00:00.000Z"): SessionEntry {
  return {
    type: "custom",
    customType: SUBAGENT_RECORD_ENTRY,
    data,
    id: `entry-${++entrySeq}`,
    parentId: null,
    timestamp,
  } as SessionEntry;
}

/** The data half of an entry, with everything a tombstone needs. */
function recordData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "agent-1",
    type: "general-purpose",
    description: "find flaky tests",
    status: "completed",
    startedAt: Date.parse("2026-01-01T00:00:00Z"),
    completedAt: Date.parse("2026-01-01T00:01:00Z"),
    handle: "general-purpose",
    sessionFile: sessionFile(),
    toolUses: 4,
    lifetimeUsage: { input: 100, output: 50, cacheWrite: 10, cost: 0.02 },
    ...overrides,
  };
}

function fakeSession() {
  return {
    steer: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn(),
    subscribe: vi.fn(() => () => {}),
    messages: [],
    getActiveToolNames: vi.fn(() => []),
  } as any;
}

describe("AgentManager.restoreTombstones", () => {
  let mgr: AgentManager;

  afterEach(async () => {
    await mgr?.dispose();
  });

  it("rebuilds a reopenable tombstone from a record entry", () => {
    mgr = new AgentManager(() => {});
    expect(mgr.restoreTombstones([recordEntry(recordData())])).toBe(1);

    const [tombstone] = mgr.listTombstones();
    expect(tombstone).toMatchObject({
      handle: "general-purpose",
      type: "general-purpose",
      description: "find flaky tests",
      sessionFile: sessionFile(),
      status: "completed",
      toolUses: 4,
    });
    expect(tombstone.lifetimeUsage).toEqual({ input: 100, output: 50, cacheWrite: 10, cost: 0.02 });

    // The whole point: the name resolves to something that can be reopened.
    expect(mgr.resolveMention("general-purpose")).toEqual({ kind: "tombstone", entry: tombstone });
  });

  it("counts a restored agent in the session total", () => {
    // The `/agents` headline is a session total, and after `/resume` the only
    // record of the agents this session ran is what the file gives back — so a
    // restored tombstone has to be counted, or History would list more work
    // than the total admits.
    mgr = new AgentManager(() => {});
    mgr.restoreTombstones([recordEntry(recordData())]);

    const title = agentsMenuTitle(mgr.listAgents(), mgr.listTombstones());
    // Weighted: 3 × 50 + 100 + 10 = 260; 1 run over the entry's 60s.
    expect(title).toContain("Session total: 260 token · ~$0.02 · 󱁤 4 · 1 run · 60.0s");
  });

  it("keeps the alias addressable too", () => {
    mgr = new AgentManager(() => {});
    mgr.restoreTombstones([recordEntry(recordData({ alias: "auth-audit" }))]);

    expect(mgr.resolveMention("auth-audit")?.kind).toBe("tombstone");
    expect(mgr.resolveMention("general-purpose")?.kind).toBe("tombstone");
  });

  it("restores the spawn parameters, dropping values it cannot trust", () => {
    // The entry is a file, not a typed API: an unknown thinking level or a
    // non-boolean flag must be dropped rather than forwarded into a spawn.
    mgr = new AgentManager(() => {});
    mgr.restoreTombstones([recordEntry(recordData({
      spawnParams: {
        model: "anthropic/claude-haiku-4-5",
        thinkingLevel: "ultra",
        maxTurns: -1,
        maxContextLength: 50_000,
        isolated: "yes",
        inheritContext: false,
        unknown: 1,
      },
    }))]);

    expect(mgr.listTombstones()[0].spawnParams).toEqual({
      model: "anthropic/claude-haiku-4-5",
      maxContextLength: 50_000,
      inheritContext: false,
    });
  });

  it("ignores records it cannot reopen", () => {
    // A guessed handle would address the wrong conversation, and a missing file
    // leaves nothing to reopen — both are skipped, not restored half-usable.
    mgr = new AgentManager(() => {});
    const entries = [
      recordEntry(recordData({ sessionFile: join(tmp, "gone.jsonl") })),
      recordEntry(recordData({ handle: undefined })), // nested child
      recordEntry(recordData({ sessionFile: undefined })), // in-memory session
      recordEntry(recordData({ handle: "explore" }), "2026-01-01T00:00:01Z"),
      { type: "custom", customType: "someone-else", data: recordData(), id: "x", parentId: null, timestamp: "2026-01-01T00:00:00Z" } as SessionEntry,
    ];

    expect(mgr.restoreTombstones(entries)).toBe(1);
    expect(mgr.listTombstones().map(t => t.handle)).toEqual(["explore"]);
  });

  it("takes the newest record per handle", () => {
    // The file is append-only: a re-spawn under the same handle leaves the old
    // entry behind, and restoring that one would reopen the wrong conversation.
    mgr = new AgentManager(() => {});
    mgr.restoreTombstones([
      recordEntry(recordData({ description: "old", completedAt: 1_000 })),
      recordEntry(recordData({ description: "new", completedAt: 2_000 })),
    ]);

    expect(mgr.listTombstones()).toHaveLength(1);
    expect(mgr.listTombstones()[0].description).toBe("new");
  });

  it("caps the index instead of restoring every agent the session ever ran", () => {
    mgr = new AgentManager(() => {});
    const entries = Array.from({ length: 105 }, (_, i) =>
      recordEntry(recordData({ handle: `explore-${i}`, alias: undefined, completedAt: i })));

    expect(mgr.restoreTombstones(entries)).toBe(100);
    const handles = mgr.listTombstones().map(t => t.handle);
    expect(handles).toContain("explore-104");
    expect(handles).not.toContain("explore-0");
  });

  it("does not hand a live record's name to a restored tombstone", async () => {
    mgr = new AgentManager(() => {});
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "done", session: fakeSession(), aborted: false, steered: false,
    } as any);
    mgr.spawn({} as any, { cwd: tmp } as any, "general-purpose", "go", {
      description: "live one",
      isBackground: true,
    });
    await flush();

    expect(mgr.restoreTombstones([recordEntry(recordData({ description: "from disk" }))])).toBe(0);
    expect(mgr.resolveMention("general-purpose")?.kind).toBe("live");
  });
});

describe("session_start rebuild", () => {
  let hermetic: Hermetic | undefined;
  let lifecycle: Map<string, any> | undefined;

  afterEach(async () => {
    await lifecycle?.get("session_shutdown")?.({}, ctx());
    delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
    lifecycle = undefined;
    hermetic?.restore();
    hermetic = undefined;
  });

  /** Boot the real extension; only the first call creates the hermetic env. */
  function boot(): { pi: any; tools: Map<string, any>; lifecycle: Map<string, any> } {
    hermetic ??= hermeticDir({ settings: { outputTranscript: false, schedulingEnabled: false } });
    const booted = makePi();
    subagentsExtension(booted.pi);
    lifecycle = booted.lifecycle;
    return booted;
  }

  /**
   * Spawn a background agent and let it settle, keeping its session file. The
   * run is held open until the file is set, so the completion — and with it the
   * record entry under test — sees a real `sessionFile`.
   */
  async function settleWithSessionFile(
    pi: any,
    tools: Map<string, any>,
    params: Record<string, unknown> = {},
    callCtx = ctx(),
  ): Promise<Record<string, unknown>> {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const session = fakeSession();
    vi.mocked(runAgent).mockImplementationOnce(async (_c: any, _t: any, _p: any, options: any) => {
      options.onSessionCreated?.(session);
      await gate;
      return { responseText: "done", session, aborted: false, steered: false } as any;
    });

    const result = await tools.get("Agent").execute(
      "tc-spawn",
      { prompt: "go", description: "find flaky tests", subagent_type: "general-purpose", run_in_background: true, ...params },
      undefined,
      undefined,
      callCtx,
    );
    const record = manager().getRecord(agentIdOf(result));
    record.sessionFile = sessionFile();
    writeFileSync(record.sessionFile, "");
    release();
    await flush();

    const entry = vi.mocked(pi.appendEntry).mock.calls.filter(([type]) => type === SUBAGENT_RECORD_ENTRY).pop();
    if (!entry) throw new Error("no record entry appended");
    return entry[1] as Record<string, unknown>;
  }

  /** A session context whose active branch carries `entries`. */
  const resumedCtx = (entries: SessionEntry[], extra: SessionEntry[] = []) => ctx({
    sessionManager: {
      getSessionId: () => "s-resumed",
      getBranch: () => entries,
      // Present but deliberately wider: the rebuild must read the branch, not
      // every entry the file happens to contain.
      getEntries: () => [...entries, ...extra],
    },
  });

  /** Simulate a process reload: shut the first extension down, boot a second. */
  async function reload(): Promise<{ pi: any; tools: Map<string, any>; lifecycle: Map<string, any> }> {
    await lifecycle?.get("session_shutdown")?.({}, ctx());
    delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
    return boot();
  }

  it("starts the session total from zero", async () => {
    // The headline is a session total: what the previous session folded into
    // the evicted store must not survive the `/new` that opened this one.
    accumulateEvictedStats({
      lifetimeUsage: { input: 1_000, output: 500, cacheWrite: 100 },
      toolUses: 9,
      durationMs: 60_000,
      runs: 3,
    });
    const { lifecycle } = boot();

    await lifecycle.get("session_start")?.({}, resumedCtx([]));

    expect(getEvictedStats()).toEqual({
      lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
      toolUses: 0,
      durationMs: 0,
      runs: 0,
    });
  });

  it("records the handle and session file when an agent settles", async () => {
    const { pi, tools } = boot();
    const data = await settleWithSessionFile(pi, tools);

    expect(data).toMatchObject({
      handle: "general-purpose",
      sessionFile: sessionFile(),
      type: "general-purpose",
      toolUses: 0,
    });
    expect(data.lifetimeUsage).toEqual({ input: 0, output: 0, cacheWrite: 0, cost: 0 });
  });

  it("reopens the conversation by id after a reload", async () => {
    const first = boot();
    const data = await settleWithSessionFile(first.pi, first.tools);
    const second = await reload();

    await second.lifecycle.get("session_start")?.({}, resumedCtx([recordEntry(data)]));
    vi.mocked(runAgent).mockClear();

    const result = await second.tools.get("Agent").execute(
      "tc-resume",
      { prompt: "keep going", description: "keep going", subagent_type: "general-purpose", resume: data.id },
      undefined,
      undefined,
      ctx(),
    );

    expect(vi.mocked(runAgent)).toHaveBeenCalledWith(
      expect.anything(),
      "general-purpose",
      "keep going",
      expect.objectContaining({ resumeSessionFile: sessionFile() }),
    );
    expect(textOf(result)).toContain("resumed in background");
  });

  it("reopens the conversation by handle after a reload", async () => {
    const first = boot();
    const data = await settleWithSessionFile(first.pi, first.tools);
    const second = await reload();

    await second.lifecycle.get("session_start")?.({}, resumedCtx([recordEntry(data)]));
    vi.mocked(runAgent).mockClear();

    await second.lifecycle.get("input")(
      { type: "input", text: "@general-purpose keep going", source: "interactive" },
      ctx(),
    );
    await flush();

    expect(vi.mocked(runAgent)).toHaveBeenCalledWith(
      expect.anything(),
      "general-purpose",
      "keep going",
      expect.objectContaining({ resumeSessionFile: sessionFile() }),
    );
  });

  it("writes the caller-supplied spawn parameters into the record entry", async () => {
    const { pi, tools } = boot();
    const { model, ctx: c } = modelCtx();
    const data = await settleWithSessionFile(pi, tools, {
      model: "haiku", thinking: "high", max_turns: 3, max_context_length: 50_000,
      isolated: true, inherit_context: true,
    }, c);

    expect(data.spawnParams).toEqual({
      model: `${model.provider}/${model.id}`,
      thinkingLevel: "high",
      maxTurns: 3,
      maxContextLength: 50_000,
      isolated: true,
      inheritContext: true,
    });
  });

  it("replays the persisted spawn parameters after a reload", async () => {
    // This is the whole point of writing them down: the in-memory record is
    // gone on reload, and the reopened conversation must still run with the
    // settings its spawn pinned rather than today's frontmatter.
    const first = boot();
    const { model, ctx: c } = modelCtx();
    const data = await settleWithSessionFile(first.pi, first.tools, {
      model: "haiku", thinking: "high", max_turns: 3, isolated: true,
    }, c);
    const second = await reload();

    await second.lifecycle.get("session_start")?.({}, resumedCtx([recordEntry(data)]));
    vi.mocked(runAgent).mockClear();

    await second.tools.get("Agent").execute(
      "tc-resume",
      { prompt: "keep going", description: "keep going", subagent_type: "general-purpose", resume: data.id },
      undefined,
      undefined,
      c,
    );

    expect(vi.mocked(runAgent)).toHaveBeenCalledWith(
      expect.anything(),
      "general-purpose",
      "keep going",
      expect.objectContaining({
        resumeSessionFile: sessionFile(),
        model,
        thinkingLevel: "high",
        maxTurns: 3,
        isolated: true,
      }),
    );
  });

  it("ignores records from a branch the session is not resuming", async () => {
    const first = boot();
    const data = await settleWithSessionFile(first.pi, first.tools);
    const second = await reload();

    // The entry is in the file (getEntries) but not on the active branch: this
    // is `/tree` — the spawning conversation was navigated away from.
    await second.lifecycle.get("session_start")?.({}, resumedCtx([], [recordEntry(data)]));

    const result = await second.tools.get("Agent").execute(
      "tc-resume",
      { prompt: "keep going", description: "keep going", subagent_type: "general-purpose", resume: data.id },
      undefined,
      undefined,
      ctx(),
    );

    expect(textOf(result)).toContain("Agent not found");
  });

  it("does not restore anything in a new session", async () => {
    const first = boot();
    const data = await settleWithSessionFile(first.pi, first.tools);
    const second = await reload();

    // `/new`: no entries at all, which is what keeps new sessions from
    // inheriting the previous one's handles.
    await second.lifecycle.get("session_start")?.({}, resumedCtx([]));

    const result = await second.tools.get("Agent").execute(
      "tc-resume",
      { prompt: "keep going", description: "keep going", subagent_type: "general-purpose", resume: data.id },
      undefined,
      undefined,
      ctx(),
    );

    expect(textOf(result)).toContain("Agent not found");
  });
});
