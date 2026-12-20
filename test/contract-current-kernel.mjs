#!/usr/bin/env node
/**
 * Contract check for dsh-remember-agents against the installed DSH kernel.
 * Defaults to the desktop installation; override with DSH_KERNEL_DIR pointing at
 * node_modules/@deepseek-ai/dsh. Read-only: only reads package sources and manifests.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const kernelDir = path.resolve(process.env.DSH_KERNEL_DIR
  ?? "D:/Agent/DeepSeek Harness/resources/app/dsh/node_modules/@deepseek-ai/dsh");
const packagesDir = path.dirname(kernelDir);
const requireFromKernel = createRequire(path.join(kernelDir, "package.json"));
const semver = requireFromKernel("semver");

const kernelPkg = JSON.parse(fs.readFileSync(path.join(kernelDir, "package.json"), "utf8"));
const pluginPkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
const results = [];

function read(packageName, relative) {
  return fs.readFileSync(path.join(packagesDir, packageName, "src", relative), "utf8");
}
function check(name, fn) {
  try {
    const detail = fn();
    results.push({ name, ok: true, detail: typeof detail === "string" ? detail : "" });
  } catch (error) {
    results.push({ name, ok: false, detail: error.message });
  }
}
function matches(source, pattern, label) {
  assert.match(source, pattern, `missing/renamed: ${label}`);
}
function absent(source, pattern, label) {
  assert.doesNotMatch(source, pattern, `unexpected: ${label}`);
}

const agentIndex = read("dsh-agent", "index.ts");
const runtimeTypes = read("dsh-agent", "runtime-types.ts");
const sessionTypes = read("dsh-session", "types.ts");
const sessionMain = read("dsh-session", "session.ts");
const childAgent = read("dsh-subagent", "child-agent.ts");
const subagentTypes = read("dsh-subagent", "types.ts");
const subagentManager = read("dsh-subagent", "manager.ts");
const systemPrompt = read("dsh-system-prompt", "index.ts");
const toolContracts = read("dsh-tools", "contracts.ts");
const toolEvents = read("dsh-tools", "events.ts");
const jobRegistry = read("dsh-jobs", "index.ts");
const jobView = read("dsh-jobs", "view.ts");
const localJobs = read("dsh-jobs-local", "index.ts");
const compatibility = read("dsh-app-boot", "plugin-compatibility.ts");
const profileBoot = read("dsh-app-boot", "profile.ts");

check("kernel package identity", () => {
  assert.equal(kernelPkg.name, "@deepseek-ai/dsh");
  assert.match(kernelPkg.version, /^\d+\.\d+\.\d+/);
  return `${kernelPkg.name} ${kernelPkg.version}`;
});
check("manifest engines.dsh accepts running kernel (includePrerelease)", () => {
  const range = pluginPkg.engines?.dsh;
  assert.equal(typeof range, "string");
  assert.ok(semver.satisfies(kernelPkg.version, range, { includePrerelease: true }),
    `${kernelPkg.version} does not satisfy ${range}`);
  matches(compatibility, /semver\.satisfies\(runtimeVersion, range, \{ includePrerelease: true \}\)/, "plugin-compatibility prerelease policy");
  return `dsh-remember-agents ${pluginPkg.version}: engines.dsh ${range} ⊇ ${kernelPkg.version}`;
});
check("dsh.bundle.patch string is a supported profile layer", () => {
  assert.equal(typeof pluginPkg.dsh?.bundle?.patch, "string");
  matches(profileBoot, /typeof bundle\.patch === 'string' \? \[bundle\.patch\] : bundle\.patch/, "bundle patch normalisation");
  return pluginPkg.dsh.bundle.patch;
});
check("ctx.agents service: get/list, no isOwnedBy in this kernel", () => {
  matches(agentIndex, /export class AgentRegistry extends Service/, "AgentRegistry export");
  matches(agentIndex, /super\(ctx, 'agents'\)/, "service name agents");
  matches(agentIndex, /get\(id: SessionId\): Agent \| undefined/, "AgentRegistry.get");
  matches(agentIndex, /list\(\): Agent\[\]/, "AgentRegistry.list");
  absent(agentIndex, /\bisOwnedBy\b/, "AgentRegistry.isOwnedBy");
  return "get(id)/list() only";
});
check("Agent.status values and agent/pre-step payload", () => {
  matches(runtimeTypes, /export type AgentStatus = 'idle' \| 'running'/, "AgentStatus union");
  matches(runtimeTypes, /readonly status: AgentStatus/, "Agent.status");
  matches(runtimeTypes, /'agent\/pre-step'\(this: Scoped<Agent>, payload: \{ agent: Agent; .*?turn: number; step: number;/, "agent/pre-step signature");
  return "status idle|running; pre-step carries {agent, turn, step}";
});
check("durable child ownership: SessionHeader.parentSession + origin subagent", () => {
  matches(sessionTypes, /export interface SessionHeader \{[\s\S]*?readonly parentSession\?: SessionId/, "SessionHeader.parentSession");
  matches(sessionTypes, /export type SessionOrigin = 'subagent' \| 'side' \| 'rewind'/, "SessionOrigin union");
  matches(sessionTypes, /readonly origin\?: SessionOrigin/, "SessionHeader.origin");
  matches(sessionMain, /readonly header: SessionHeader/, "Session.header");
  matches(childAgent, /parentSession: parentHeader\.id/, "childSessionMeta.parentSession");
  matches(childAgent, /origin: 'subagent'/, "childSessionMeta.origin");
  return "child.session.header.{origin,parentSession}";
});
check("subagent/start and subagent/end payload + runId pairing", () => {
  matches(subagentTypes, /export interface SubagentRunInfo \{[\s\S]*?readonly runId: SubagentRunId[\s\S]*?readonly provider: string[\s\S]*?readonly parentSessionId: SessionId[\s\S]*?readonly id: SessionId[\s\S]*?readonly local: boolean/, "SubagentRunInfo fields");
  matches(subagentTypes, /export interface SubagentRunEndInfo extends SubagentRunInfo \{[\s\S]*?readonly stopReason:/, "SubagentRunEndInfo");
  matches(subagentManager, /emitLifecycle\('subagent\/start', this\.runInfo\(activation\), root\)/, "subagent/start emission");
  matches(subagentManager, /emitLifecycle\('subagent\/end', \{[\s\S]*?stopReason: terminal\.stopReason/, "subagent/end emission");
  matches(subagentManager, /parentSessionId: activation\.ancestors\.at\(-1\) as SessionId/, "parentSessionId source");
  return "runId/provider/parentSessionId/id/local; end carries same runId";
});
check("system prompt context API and SUBAGENT_DELEGATION order", () => {
  matches(systemPrompt, /SUBAGENT_DELEGATION: 120/, "order 120");
  matches(systemPrompt, /getContextOrder\(name: PromptContextOrderName\): number/, "getContextOrder");
  matches(systemPrompt, /context\(context: PromptContext\): \(\) => void/, "systemPrompt.context");
  return "order=120, context() returns disposer";
});
check("tool hook contracts: deny + additionalContexts", () => {
  matches(toolEvents, /'tools\/pre-execute'\(this: Scoped<ToolsService>, exec: ToolExecution, next: \(\) => Promise<PreToolDecision>\): Promise<PreToolDecision>/, "tools/pre-execute");
  matches(toolEvents, /'tools\/post-execute'\(this: Scoped<ToolsService>, exec: ToolExecution, result: Readonly<ToolExecutionResult>, next: \(\) => Promise<PostToolDecision>\): Promise<PostToolDecision>/, "tools/post-execute");
  matches(toolContracts, /\{ kind: 'deny'; reason: string; info\?: ToolErrorInfo \}/, "PreToolDecision deny");
  matches(toolContracts, /kind: 'accept'; content\?: ContentBlock\[\]; value\?: never; additionalContexts\?: UserMessage\[\]/, "PostToolDecision additionalContexts");
  return "deny{reason} + post decision additionalContexts[]";
});
check("jobs: ctx.jobs list(caller) and JobView.owner is a session id string", () => {
  matches(jobRegistry, /super\(ctx, 'jobs'\)/, "service name jobs");
  matches(localJobs, /list\(caller\?: SessionId\): JobView\[\]/, "LocalJobRegistry.list");
  matches(localJobs, /\.filter\(job => job\.owner === undefined \|\| job\.owner\.id === caller\)/, "caller filtering");
  matches(jobView, /export type JobStatus = 'running' \| 'stopping' \| 'completed' \| 'killed' \| 'failed'/, "JobStatus union");
  matches(jobView, /readonly owner\?: SessionId/, "JobView.owner");
  return "list(caller) + owner?: SessionId; live statuses running/stopping";
});

let failed = 0;
for (const result of results) {
  if (!result.ok) failed++;
  console.log(`${result.ok ? "ok" : "FAIL"} - ${result.name}${result.detail ? ` :: ${result.detail}` : ""}`);
}
console.log(`\n${results.length - failed}/${results.length} contract checks passed against ${kernelPkg.name} ${kernelPkg.version}; looked under ${packagesDir}`);
process.exitCode = failed === 0 ? 0 : 1;
