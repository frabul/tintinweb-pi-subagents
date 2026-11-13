/**
 * Agent tool `resume` against an agent that was already cleaned up.
 *
 * A finished record is swept ten minutes later, but when `rememberAgents`
 * persisted its session the conversation is still on disk — which is what makes
 * `@handle` work "much later". The model has no `@` to type: its only route to
 * that conversation is `resume`, so a sweep must not turn a resumable agent
 * into "not found".
 *
 * Booted through the real extension: the resolution (id → handle → tombstone)
 * and the spawn that reopens the session file are the whole subject.
 */
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { resumeAgent, runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { ctx, flush, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

let hermetic: Hermetic | undefined;
let booted: Map<string, any> | undefined;

/** Enough of an AgentSession for the manager's and index's hooks. */
function fakeSession() {
  return {
    steer: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn(),
    subscribe: vi.fn(() => () => {}),
    messages: [],
    getActiveToolNames: vi.fn(() => []),
  } as any;
}

function boot() {
  hermetic = hermeticDir({ settings: { outputTranscript: false, schedulingEnabled: false } });
  const b = makePi();
  subagentsExtension(b.pi);
  booted = b.lifecycle;
  return b;
}

const manager = () => (globalThis as any)[Symbol.for("pi-subagents:manager")];
const agentIdOf = (result: any) => /Agent ID: (\S+)/.exec(textOf(result))![1];

/** A registry that can resolve the haiku model used by the replay tests. */
function modelCtx() {
  const model = { provider: "anthropic", id: "claude-haiku-4-5", name: "Claude Haiku 4.5" };
  return { model, ctx: ctx({ modelRegistry: { find: vi.fn(() => model), getAvailable: vi.fn(() => [model]) } }) };
}

async function spawnSettled(tools: Map<string, any>, type = "general-purpose"): Promise<string> {
  const r = await tools.get("Agent").execute(
    "tc-spawn",
    { prompt: "go", description: "find flaky tests", subagent_type: type, run_in_background: true },
    undefined,
    undefined,
    ctx(),
  );
  await flush();
  return agentIdOf(r);
}

/** Where the evicted conversation lives — inside the hermetic cwd. */
const sessionPath = () => join(process.cwd(), "evicted-session.jsonl");

/**
 * Age the record past the GC cutoff and let the real cleanup timer evict it, so
 * the tombstone under test is the one the extension actually writes. The
 * session file has to exist: the dispatcher refuses a missing one, so a
 * fictional path would satisfy every "it resumed" assertion below for the wrong
 * reason.
 */
async function evict(id: string): Promise<void> {
  const record = manager().getRecord(id);
  record.sessionFile = sessionPath();
  writeFileSync(record.sessionFile, "");
  record.completedAt = Date.now() - 11 * 60_000;
  await vi.advanceTimersByTimeAsync(60_000);
}

describe("Agent tool — resume an evicted agent", () => {
  // Only the GC interval and Date are faked: everything else in the run path
  // settles on real timers, and the cleanup interval is created in the manager
  // constructor, so the fake clock has to be installed before boot().
  beforeEach(() => {
    vi.mocked(runAgent).mockReset();
    vi.mocked(resumeAgent).mockReset();
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options: any) => {
      await Promise.resolve();
      options.onSessionCreated?.(fakeSession());
      return { responseText: "done", session: fakeSession(), aborted: false, steered: false } as any;
    });
    vi.mocked(resumeAgent).mockResolvedValue({ text: "resumed answer" } as any);
    vi.useFakeTimers({ toFake: ["setInterval", "Date"] });
  });

  afterEach(async () => {
    // Before teardown: dispose awaits a shutdown without the fake clock.
    vi.useRealTimers();
    await booted?.get("session_shutdown")?.();
    delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
    booted = undefined;
    hermetic?.restore();
    hermetic = undefined;
  });

  it("reopens the evicted conversation from its session file instead of failing", async () => {
    const { tools } = boot();
    const id = await spawnSettled(tools);
    await evict(id);
    expect(manager().getRecord(id)).toBeUndefined();

    vi.mocked(runAgent).mockClear();
    const r = await tools.get("Agent").execute(
      "tc-resume",
      { prompt: "keep going", description: "keep going", subagent_type: "general-purpose", resume: id },
      undefined,
      undefined,
      ctx(),
    );

    expect(vi.mocked(runAgent)).toHaveBeenCalledWith(
      expect.anything(),
      "general-purpose",
      "keep going",
      expect.objectContaining({ resumeSessionFile: sessionPath() }),
    );
    expect(textOf(r)).toContain("resumed in background");
    expect(textOf(r)).toContain("Agent ID:");

    // The reopened record takes the tombstone's names back, so every later
    // reference to that conversation keeps meaning the same agent.
    const resumedId = agentIdOf(r);
    expect(manager().getRecord(resumedId).handle).toBe("general-purpose");
  });

  it("accepts the handle, like every other argument that names an agent", async () => {
    const { tools } = boot();
    const id = await spawnSettled(tools);
    await evict(id);

    vi.mocked(runAgent).mockClear();
    await tools.get("Agent").execute(
      "tc-resume",
      { prompt: "keep going", description: "keep going", subagent_type: "general-purpose", resume: "general-purpose" },
      undefined,
      undefined,
      ctx(),
    );

    expect(vi.mocked(runAgent)).toHaveBeenCalledWith(
      expect.anything(),
      "general-purpose",
      "keep going",
      expect.objectContaining({ resumeSessionFile: sessionPath() }),
    );
  });

  it("resumes a live agent by handle too", async () => {
    const { tools } = boot();
    const id = await spawnSettled(tools);

    vi.mocked(resumeAgent).mockImplementation(() => new Promise(() => {}));
    const r = await tools.get("Agent").execute(
      "tc-resume",
      { prompt: "keep going", description: "keep going", subagent_type: "general-purpose", resume: "general-purpose" },
      undefined,
      undefined,
      ctx(),
    );

    expect(vi.mocked(resumeAgent)).toHaveBeenCalledTimes(1);
    expect(textOf(r)).toContain(`Agent ID: ${id}`);
  });

  it("does not fork the conversation when a stale id is used after a reopen", async () => {
    // `resume: <old id>` still answers through the tombstone, whose handle a
    // live record now holds. Reopening the same session file a second time
    // would put two sessions on one transcript; continue the live one instead.
    const { tools } = boot();
    const oldId = await spawnSettled(tools);
    await evict(oldId);

    const first = await tools.get("Agent").execute(
      "tc-resume-1",
      { prompt: "keep going", description: "keep going", subagent_type: "general-purpose", resume: "general-purpose" },
      undefined,
      undefined,
      ctx(),
    );
    const reopenedId = agentIdOf(first);

    vi.mocked(runAgent).mockClear();
    vi.mocked(resumeAgent).mockClear();
    vi.mocked(resumeAgent).mockImplementation(() => new Promise(() => {}));
    const second = await tools.get("Agent").execute(
      "tc-resume-2",
      { prompt: "one more thing", description: "one more thing", subagent_type: "general-purpose", resume: oldId },
      undefined,
      undefined,
      ctx(),
    );

    expect(vi.mocked(runAgent)).not.toHaveBeenCalled();
    expect(textOf(second)).toContain(`Agent ID: ${reopenedId}`);
  });

  it("lets the call's model and thinking override the resumed agent's frontmatter", async () => {
    // A reopen used to forward neither, so a resume silently ran on the agent
    // file's defaults even when the caller asked for a different model or level
    // — the opposite of what a fresh spawn does with the same parameters.
    const { tools } = boot();
    const id = await spawnSettled(tools);
    await evict(id);

    const model = { provider: "anthropic", id: "claude-haiku-4-5", name: "Claude Haiku 4.5" };
    vi.mocked(runAgent).mockClear();
    await tools.get("Agent").execute(
      "tc-resume",
      {
        prompt: "keep going",
        description: "keep going",
        subagent_type: "general-purpose",
        resume: id,
        model: "anthropic/claude-haiku-4-5",
        thinking: "high",
        max_turns: 3,
      },
      undefined,
      undefined,
      ctx({
        model: { provider: "anthropic", id: "claude-opus-4-5" },
        modelRegistry: { find: vi.fn(() => model), getAvailable: vi.fn(() => [model]) },
      }),
    );

    expect(vi.mocked(runAgent)).toHaveBeenCalledWith(
      expect.anything(),
      "general-purpose",
      "keep going",
      expect.objectContaining({
        resumeSessionFile: sessionPath(),
        model,
        thinkingLevel: "high",
        maxTurns: 3,
      }),
    );
  });

  it("forwards nothing when the call overrides nothing, so the frontmatter decides", async () => {
    const { tools } = boot();
    const id = await spawnSettled(tools);
    await evict(id);

    vi.mocked(runAgent).mockClear();
    await tools.get("Agent").execute(
      "tc-resume",
      { prompt: "keep going", description: "keep going", subagent_type: "general-purpose", resume: id, thinking: "  " },
      undefined,
      undefined,
      ctx(),
    );

    const options = vi.mocked(runAgent).mock.calls[0][3] as any;
    expect(options.resumeSessionFile).toBe(sessionPath());
    expect(options.model).toBeUndefined();
    // A blank string is an omission, not a request for the session default.
    expect(options.thinkingLevel).toBeUndefined();
    expect(options.maxTurns).toBeUndefined();
  });

  it("reports a deleted session file and frees the handle", async () => {
    const { tools } = boot();
    const id = await spawnSettled(tools);
    await evict(id);
    unlinkSync(sessionPath());
    vi.mocked(runAgent).mockClear();

    const r = await tools.get("Agent").execute(
      "tc-resume",
      { prompt: "keep going", description: "keep going", subagent_type: "general-purpose", resume: id },
      undefined,
      undefined,
      ctx(),
    );

    expect(vi.mocked(runAgent)).not.toHaveBeenCalled();
    expect(textOf(r)).toContain("session file is gone");

    // The tombstone is dropped, so the id no longer resolves at all rather than
    // failing every time forever.
    const again = await tools.get("Agent").execute(
      "tc-resume-again",
      { prompt: "keep going", description: "keep going", subagent_type: "general-purpose", resume: id },
      undefined,
      undefined,
      ctx(),
    );
    expect(textOf(again)).toContain("Agent not found");
  });

  it("refuses when the agent type is gone, and keeps the tombstone for a later retry", async () => {
    hermetic = hermeticDir({
      settings: { outputTranscript: false, schedulingEnabled: false },
      agentFiles: { scout: "---\ndescription: scouts\n---\nbody" },
    });
    const b = makePi();
    subagentsExtension(b.pi);
    booted = b.lifecycle;
    const scoutFile = join(process.cwd(), ".pi", "agents", "scout.md");

    const id = await spawnSettled(b.tools, "scout");
    await evict(id);
    unlinkSync(scoutFile);
    vi.mocked(runAgent).mockClear();

    const r = await b.tools.get("Agent").execute(
      "tc-resume",
      { prompt: "keep going", description: "keep going", subagent_type: "scout", resume: id },
      undefined,
      undefined,
      ctx(),
    );

    expect(vi.mocked(runAgent)).not.toHaveBeenCalled();
    expect(textOf(r)).toContain("no longer available");

    // Re-enabling the agent revives the same conversation — the refusal must
    // not have dropped the only pointer to it.
    writeFileSync(scoutFile, "---\ndescription: scouts\n---\nbody");
    vi.mocked(runAgent).mockClear();
    await b.tools.get("Agent").execute(
      "tc-resume-2",
      { prompt: "keep going", description: "keep going", subagent_type: "scout", resume: id },
      undefined,
      undefined,
      ctx(),
    );
    expect(vi.mocked(runAgent)).toHaveBeenCalledWith(
      expect.anything(),
      "scout",
      "keep going",
      expect.objectContaining({ resumeSessionFile: sessionPath() }),
    );
  });

  it("replays the parameters the original spawn set when the resume call sets none", async () => {
    // An evicted agent is reopened by a fresh spawn, so anything the original
    // call pinned is gone unless it was persisted with the record. Replaying it
    // is what makes `@handle` continue the same configuration rather than
    // today's frontmatter.
    const { tools } = boot();
    const { model, ctx: c } = modelCtx();
    const spawned = await tools.get("Agent").execute(
      "tc-spawn",
      {
        prompt: "go", description: "find flaky tests", subagent_type: "general-purpose",
        model: "haiku", thinking: "high", max_turns: 3, max_context_length: 50_000,
        isolated: true, inherit_context: true,
      },
      undefined, undefined, c,
    );
    const id = agentIdOf(spawned);
    await flush();
    await evict(id);
    expect(manager().getRecord(id)).toBeUndefined();

    vi.mocked(runAgent).mockClear();
    await tools.get("Agent").execute(
      "tc-resume",
      { prompt: "keep going", description: "keep going", subagent_type: "general-purpose", resume: id },
      undefined, undefined, c,
    );

    expect(vi.mocked(runAgent)).toHaveBeenCalledWith(
      expect.anything(),
      "general-purpose",
      "keep going",
      expect.objectContaining({
        resumeSessionFile: sessionPath(),
        model,
        thinkingLevel: "high",
        maxTurns: 3,
        maxContextLength: 50_000,
        isolated: true,
        inheritContext: true,
      }),
    );
  });

  it("lets an explicit resume parameter override the one the spawn remembers", async () => {
    const { tools } = boot();
    const { model: haiku, ctx: c } = modelCtx();
    const opus = { provider: "anthropic", id: "claude-opus-4-5", name: "Claude Opus 4.5" };
    c.modelRegistry.getAvailable = vi.fn(() => [haiku, opus]);
    c.modelRegistry.find = vi.fn((_p: string, id: string) => (id === opus.id ? opus : haiku));

    const spawned = await tools.get("Agent").execute(
      "tc-spawn",
      {
        prompt: "go", description: "find flaky tests", subagent_type: "general-purpose",
        model: "haiku", thinking: "high", max_turns: 3, isolated: true,
      },
      undefined, undefined, c,
    );
    const id = agentIdOf(spawned);
    await flush();
    await evict(id);

    vi.mocked(runAgent).mockClear();
    await tools.get("Agent").execute(
      "tc-resume",
      {
        prompt: "keep going", description: "keep going", subagent_type: "general-purpose", resume: id,
        model: "anthropic/claude-opus-4-5", thinking: "low", max_turns: 7, isolated: false,
      },
      undefined, undefined, c,
    );

    expect(vi.mocked(runAgent)).toHaveBeenCalledWith(
      expect.anything(),
      "general-purpose",
      "keep going",
      expect.objectContaining({
        resumeSessionFile: sessionPath(),
        model: opus,
        thinkingLevel: "low",
        maxTurns: 7,
        isolated: false,
      }),
    );
  });
});
