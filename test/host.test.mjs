import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/* Point the plugin's diagnostic log at a throwaway directory before importing it. */
const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "remember-agents-test-"));
process.env.DSH_HOME = tempHome;
const plugin = await import("../host/index.js");
after(() => fs.rmSync(tempHome, { recursive: true, force: true }));

const PARENT = Object.freeze({ id: "parent-0001", status: "running" });

function childAgent(id, { status = "running", header } = {}) {
  const agent = { id, status };
  if (header !== undefined) agent.session = { header };
  return agent;
}

function subHeader(parentId = PARENT.id) {
  return { origin: "subagent", parentSession: parentId };
}

function createHarness({ agentsList = [], isOwnedBy, jobsList = [], config = {} } = {}) {
  const listeners = new Map();
  const contexts = [];
  const jobsCalls = [];
  const agentsService = { list: () => agentsList };
  if (isOwnedBy !== undefined) agentsService.isOwnedBy = isOwnedBy;
  const jobsService = {
    list(caller) {
      jobsCalls.push(caller);
      return typeof jobsList === "function" ? jobsList(caller) : jobsList;
    },
  };
  let disposeEffect;
  const ctx = {
    systemPrompt: {
      getContextOrder(name) {
        return name === "SUBAGENT_DELEGATION" ? 120 : undefined;
      },
      context(contribution) {
        contexts.push(contribution);
        return () => {
          const index = contexts.indexOf(contribution);
          if (index >= 0) contexts.splice(index, 1);
        };
      },
    },
    effect(fn) {
      disposeEffect = fn();
    },
    on(event, handler) {
      let set = listeners.get(event);
      if (set === undefined) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(handler);
      return () => set.delete(handler);
    },
    get(name) {
      if (name === "agents") return agentsService;
      if (name === "jobs") return jobsService;
      return undefined;
    },
  };
  plugin.apply(ctx, config);
  return {
    contexts,
    listeners,
    jobsCalls,
    ctx,
    emit(event, ...args) {
      for (const handler of [...(listeners.get(event) ?? [])]) handler(...args);
    },
    async invoke(event, ...args) {
      const handlers = [...(listeners.get(event) ?? [])];
      assert.ok(handlers.length > 0, `handler registered for ${event}`);
      let out;
      for (const handler of handlers) out = await handler(...args);
      return out;
    },
    call(event, ...args) {
      const handlers = [...(listeners.get(event) ?? [])];
      assert.ok(handlers.length > 0, `handler registered for ${event}`);
      let out;
      for (const handler of handlers) out = handler(...args);
      return out;
    },
    text(agent) {
      assert.equal(contexts.length, 1, "exactly one runtime-context provider");
      return contexts[0].text({ agent });
    },
    dispose() {
      disposeEffect?.();
      disposeEffect = undefined;
    },
  };
}

function textOf(decision) {
  return decision?.additionalContexts?.map((entry) => entry.content.map((block) => block.text).join("")).join("\n") ?? "";
}

test("registers the runtime-context provider at the SUBAGENT_DELEGATION order", () => {
  const harness = createHarness();
  assert.equal(harness.contexts.length, 1);
  assert.equal(harness.contexts[0].name, "remember-agents:live");
  assert.equal(harness.contexts[0].order, 120);
  assert.equal(harness.contexts[0].required, true);
  assert.equal(harness.contexts[0].interpolate, false);
  assert.equal(harness.text(PARENT), "");
  harness.dispose();
  assert.equal(harness.contexts.length, 0);
  assert.equal(harness.listeners.get("subagent/start").size, 0);
});

test("current kernel: ownership comes from durable SessionHeader lineage, not isOwnedBy", () => {
  const alpha = childAgent("sub-alpha-00000001", { header: subHeader() });
  const beta = childAgent("sub-beta-00000002", { header: subHeader("another-parent") });
  const idle = childAgent("sub-idle-00000003", { status: "idle", header: subHeader() });
  const grandchild = childAgent("sub-grand-0000004", { header: subHeader(alpha.id) });
  const rewind = childAgent("rewind-0000000005", { header: { origin: "rewind", parentSession: PARENT.id } });
  const side = childAgent("side-000000000006", { header: { origin: "side", parentSession: PARENT.id } });
  const plain = childAgent("root-000000000007", { header: { cwd: "D:/work" } });
  const harness = createHarness({ agentsList: [PARENT, alpha, beta, idle, grandchild, rewind, side, plain] });
  harness.emit("subagent/start", { id: alpha.id, provider: "codex", parentSessionId: PARENT.id, runId: "run-1" });
  harness.emit("subagent/start", { id: beta.id, provider: "other", parentSessionId: "another-parent", runId: "run-2" });
  harness.emit("subagent/start", { id: grandchild.id, provider: "other", parentSessionId: alpha.id, runId: "run-3" });
  const text = harness.text(PARENT);
  assert.match(text, /Subagents you own and that are still alive \(1\):/);
  assert.ok(text.includes("- sub-alph codex — running"), text);
  for (const hidden of ["sub-beta", "sub-idle", "sub-gran", "rewind-0", "side-000", "root-000"]) {
    assert.ok(!text.includes(hidden), `must not report ${hidden}:\n${text}`);
  }
  assert.ok(!text.includes("Background jobs"), "no jobs group was requested or found");
  assert.ok(text.includes("Do not report done until they settle."));
  assert.ok(text.includes("How to collect them - these tools are NOT interchangeable:"));
  assert.ok(text.includes("- Subagents: results arrive as send_message notices."));
  assert.ok(text.includes("A one-shot subagent (subagent / subagent_fork / summon_expert*) appears in NEITHER"));
  assert.ok(!text.includes("- Background jobs:"), "jobs guidance only appears when jobs are pending");
  assert.ok(text.includes("- Never treat a miss from job_output or list_agents as the work being lost"));
});

test("legacy kernels: isOwnedBy remains a fallback only when no durable lineage is readable", () => {
  const legacy = childAgent("legacy-child-0001", { status: "running" });
  const foreign = childAgent("foreign-child-0002", { header: subHeader("someone-else") });
  const orphan = childAgent("orphan-child-0003", { status: "running" });
  const calls = [];
  const harness = createHarness({
    agentsList: [PARENT, legacy, foreign, orphan],
    isOwnedBy(id, owner) {
      calls.push([id, owner.id]);
      return id === legacy.id || id === foreign.id;
    },
  });
  harness.emit("subagent/start", { id: legacy.id, provider: "legacy-provider", parentSessionId: PARENT.id, runId: "run-legacy" });
  const text = harness.text(PARENT);
  assert.ok(text.includes("- legacy-c legacy-provider — running"), text);
  assert.ok(!text.includes("foreign-"), text);
  assert.ok(calls.some(([id]) => id === legacy.id));
  assert.ok(calls.some(([id]) => id === orphan.id));
  assert.ok(!calls.some(([id]) => id === foreign.id), "explicit durable lineage is authoritative");
});

test("event fallback: start supplies ownership and provider; end is paired by runId", () => {
  const child = childAgent("event-child-0001", { status: "running" }); // no session header, no isOwnedBy
  const unrelated = childAgent("event-other-0002", { status: "running" });
  const harness = createHarness({ agentsList: [PARENT, child, unrelated] });
  harness.emit("subagent/start", { id: child.id, provider: "worker-A", parentSessionId: PARENT.id, runId: "run-A" });
  harness.emit("subagent/start", { id: unrelated.id, provider: "worker-X", parentSessionId: "someone-else", runId: "run-X" });
  let text = harness.text(PARENT);
  assert.ok(text.includes("- event-ch worker-A — running"), text);
  assert.ok(!text.includes("event-ot"), text);
  /* A resumed child gets a new runId; a late end for the older epoch must not erase the newer record. */
  harness.emit("subagent/start", { id: child.id, provider: "worker-B", parentSessionId: PARENT.id, runId: "run-B" });
  harness.emit("subagent/end", { id: child.id, runId: "run-A" });
  text = harness.text(PARENT);
  assert.ok(text.includes("- event-ch worker-B — running"), text);
  harness.emit("subagent/end", { id: child.id, runId: "run-B" });
  assert.equal(harness.text(PARENT), "");
});

test("jobs: only this agent's running/stopping jobs, with the 0.2.2 guidance text", () => {
  const jobs = [
    { id: "bash-job-0001", kind: "bash", label: "run tests\nwith coverage", owner: PARENT.id, status: "running" },
    { id: "pwsh-job-0002", kind: "pwsh", label: "serve", owner: { id: PARENT.id }, status: "stopping" },
    { id: "bash-job-global", kind: "bash", label: "global", owner: undefined, status: "running" },
    { id: "bash-job-other0", kind: "bash", label: "other", owner: "parent-other", status: "running" },
    { id: "bash-job-done00", kind: "bash", label: "done", owner: PARENT.id, status: "completed" },
    { id: "bash-job-kill00", kind: "bash", label: "killed", owner: PARENT.id, status: "killed" },
    { id: "bash-job-fail00", kind: "bash", label: "failed", owner: PARENT.id, status: "failed" },
  ];
  const harness = createHarness({ jobsList: jobs, config: { subagents: false } });
  const text = harness.text(PARENT);
  assert.ok(harness.jobsCalls.length > 0);
  assert.ok(harness.jobsCalls.every((caller) => caller === PARENT.id), "jobs.list always receives this agent's id");
  assert.match(text, /Background jobs you started and that are still in flight \(2\):/);
  assert.ok(text.includes('- [bash] bash-job-0001 "run tests with coverage" — running'), text);
  assert.ok(text.includes('- [pwsh] pwsh-job-0002 "serve" — stopping'), text);
  for (const hidden of ["bash-job-global", "bash-job-other0", "bash-job-done00", "bash-job-kill00", "bash-job-fail00"]) {
    assert.ok(!text.includes(hidden), `must not report ${hidden}:\n${text}`);
  }
  assert.ok(text.includes("You still have 2 jobs outstanding. Do not report done until they settle."));
  assert.ok(text.includes("- Background jobs: read results with job_output / job_list, cancel with job_kill."));
  assert.ok(!text.includes("- Subagents:"), "subagents guidance only appears when subagents are pending");
});

test("both groups: counts, maxItems truncation and collection guidance", () => {
  const one = childAgent("trunc-one-000001", { header: subHeader() });
  const two = childAgent("trunc-two-000002", { header: subHeader() });
  const three = childAgent("trunc-three-00003", { header: subHeader() });
  const jobs = [{ id: "bash-job-0001", kind: "bash", label: "run tests", owner: PARENT.id, status: "running" }];
  const harness = createHarness({ agentsList: [PARENT, one, two, three], jobsList: jobs, config: { maxItems: 2 } });
  const text = harness.text(PARENT);
  assert.match(text, /Subagents you own and that are still alive \(3\):/);
  assert.ok(text.includes("- trunc-on — running"), text);
  assert.ok(text.includes("- trunc-tw — running"), text);
  assert.ok(!text.includes("trunc-th"), text);
  assert.ok(text.includes("- …and 1 more"), text);
  assert.match(text, /Background jobs you started and that are still in flight \(1\):/);
  assert.ok(text.includes("- [bash] bash-job-0001 \"run tests\" — running"), text);
  assert.ok(text.includes("You still have 3 subagents and 1 job outstanding. Do not report done until they settle."));
  assert.ok(text.includes("- Subagents: results arrive as send_message notices."));
  assert.ok(text.includes("- Background jobs: read results with job_output / job_list, cancel with job_kill."));
});

let callSeq = 0;
function execFor(agent, name, extra = {}) {
  const id = `call-${++callSeq}`;
  return { name, agent, callId: id, rootCallId: id, ...extra };
}
function okResult(text = "") {
  return { isError: false, content: [{ type: "text", text }] };
}
const NEXT = Symbol("next-decision");

test("cost guard: dispatch threshold warns once per turn, then hard-blocks one read only", async () => {
  const harness = createHarness({ config: { dispatchThreshold: 20 } });
  const agent = { id: "guard-agent", status: "running" };
  assert.equal(harness.call("agent/pre-step", { agent, turn: 1, step: 1 }, () => NEXT), NEXT);
  for (let index = 1; index <= 19; index++) {
    const decision = await harness.invoke("tools/post-execute", execFor(agent, "read"), okResult("x"), async () => ({ kind: "accept" }));
    assert.equal(textOf(decision), "", `no notice after ${index} dispatches`);
  }
  const twentieth = await harness.invoke("tools/post-execute", execFor(agent, "read"), okResult("x"), async () => ({ kind: "accept", extra: "kept" }));
  assert.equal(twentieth.extra, "kept");
  assert.equal(twentieth.additionalContexts.length, 1);
  const entry = twentieth.additionalContexts[0];
  assert.equal(entry.role, "user");
  assert.equal(entry.source.kind, "remember-agents-guard");
  assert.ok(Object.isFrozen(entry));
  assert.match(textOf(twentieth), /^Delegation check: this turn has run 20 separate tool round-trips on your own and delegated none of them\./);
  const twentyFirst = await harness.invoke("tools/post-execute", execFor(agent, "read"), okResult("x"), async () => ({ kind: "accept" }));
  assert.equal(twentyFirst.additionalContexts, undefined, "notice is emitted at most once per turn");

  assert.equal(harness.call("tools/pre-execute", execFor(agent, "write"), () => NEXT), NEXT, "write is never blocked");
  const denied = harness.call("tools/pre-execute", execFor(agent, "read"), () => NEXT);
  assert.equal(denied.kind, "deny");
  assert.match(denied.reason, /^Delegation guard: this turn has already run 21 tool round-trips on your own/);
  assert.equal(harness.call("tools/pre-execute", execFor(agent, "grep"), () => NEXT), NEXT, "at most one block per turn");

  /* A new turn resets everything, including the hard-block latch. */
  assert.equal(harness.call("agent/pre-step", { agent, turn: 2, step: 1 }, () => NEXT), NEXT);
  const freshRead = await harness.invoke("tools/post-execute", execFor(agent, "read"), okResult("x"), async () => ({ kind: "accept" }));
  assert.equal(textOf(freshRead), "");
  assert.equal(harness.call("tools/pre-execute", execFor(agent, "read"), () => NEXT), NEXT);
  harness.dispose();
});

test("cost guard: delegating silences both the notice and the block for the rest of the turn", async () => {
  const harness = createHarness({ config: { dispatchThreshold: 2 } });
  const agent = { id: "guard-delegator", status: "running" };
  harness.call("agent/pre-step", { agent, turn: 1, step: 1 }, () => NEXT);
  const dispatched = await harness.invoke("tools/post-execute", execFor(agent, "subagent"), okResult("started"), async () => ({ kind: "accept", additionalContexts: [{ keep: true }] }));
  assert.deepEqual(dispatched.additionalContexts, [{ keep: true }]);
  for (let index = 0; index < 10; index++) {
    const decision = await harness.invoke("tools/post-execute", execFor(agent, "read"), okResult("x"), async () => ({ kind: "accept" }));
    assert.equal(textOf(decision), "");
  }
  assert.equal(harness.call("tools/pre-execute", execFor(agent, "read"), () => NEXT), NEXT);
  harness.dispose();
});

test("cost guard: character threshold, nested/error exclusion and hardBlock:false", async () => {
  const harness = createHarness({ config: { dispatchThreshold: 100, costThreshold: 1000, hardBlock: false } });
  const agent = { id: "char-agent", status: "running" };
  harness.call("agent/pre-step", { agent, turn: 1, step: 1 }, () => NEXT);
  const nested = await harness.invoke("tools/post-execute", execFor(agent, "run_code", { parent: { callId: "outer" }, callId: "inner", rootCallId: "outer" }), okResult("y".repeat(5000)), async () => ({ kind: "accept" }));
  assert.equal(textOf(nested), "");
  const errored = await harness.invoke("tools/post-execute", execFor(agent, "read"), { isError: true, content: [{ type: "text", text: "z".repeat(5000) }] }, async () => ({ kind: "accept" }));
  assert.equal(textOf(errored), "");
  const partial = await harness.invoke("tools/post-execute", execFor(agent, "read"), okResult("a".repeat(999)), async () => ({ kind: "accept" }));
  assert.equal(textOf(partial), "");
  const crossed = await harness.invoke("tools/post-execute", execFor(agent, "read"), okResult("b"), async () => ({ kind: "accept" }));
  assert.match(textOf(crossed), /^Context cost check: this turn has already pulled about 1k characters \(roughly 1k tokens\) of tool output into this conversation, and nothing has been delegated\./);
  assert.equal(harness.call("tools/pre-execute", execFor(agent, "read"), () => NEXT), NEXT, "hardBlock:false only warns");
  harness.dispose();
});

test("cost guard: costGuard:false and agentless executions", async () => {
  const off = createHarness({ config: { costGuard: false, dispatchThreshold: 1 } });
  for (let index = 0; index < 3; index++) {
    const decision = await off.invoke("tools/post-execute", execFor(PARENT, "read"), okResult("x"), async () => ({ kind: "accept" }));
    assert.equal(textOf(decision), "");
  }
  assert.equal(off.call("tools/pre-execute", execFor(PARENT, "read"), () => NEXT), NEXT);
  off.dispose();

  const fallback = createHarness({ config: { dispatchThreshold: 2 } });
  for (let index = 0; index < 2; index++) {
    await fallback.invoke("tools/post-execute", execFor(undefined, "read"), okResult("x"), async () => ({ kind: "accept" }));
  }
  const blocked = fallback.call("tools/pre-execute", execFor(undefined, "read"), () => NEXT);
  assert.equal(blocked.kind, "deny");
  fallback.dispose();
});
