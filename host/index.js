import fs from "node:fs";
import os from "node:os";

/**
 * dsh-remember-agents — 让模型每一步都记得自己还有子智能体在跑、还有后台任务没结束。
 *
 * 背景（也是本插件存在的唯一理由）：
 * DSH 现有的「子智能体结束」「后台任务结束」都是一条一次性 user 消息
 * （source.kind = "subagent-settled" / "tool-jobs"，form = "notice"）。它是**事件**，不是**状态**：
 *   - 会被压缩摘要压成一行；
 *   - 会在 teardown / owner 实例变更时被静默 return 掉（dsh-subagent:notifySettlement、
 *     dsh-tool-jobs:deliverSettlement）；
 *   - 会在 owner 非 idle 时降级成 inbox，等下一条输入才被看见；
 *   - 被 job_output 读走后还会被 inbox.remove 撤回，从此无痕。
 * 于是模型侧表现为「忘了」。
 *
 * 本插件补上缺失的那一半：注册一个 ctx.systemPrompt.context() provider。
 * 它每个 step 重新求值，落在 runtime-context 快照里（每步 replace），
 * 所以压缩、裁剪、teardown 都影响不到它。稳定态返回空串，该 section 自动消失，零 token。
 */

/**
 * 声明的服务依赖。cordis 的 Inject 机制：这些服务就绪后 apply 才会被调用。
 * 只声明 systemPrompt 是因为它是必需项；agents / jobs 用 ctx.get() 软取，
 * 缺一个也照样工作（只是少一组清单），不该因此让整个插件不加载。
 */
export const inject = ["systemPrompt"];

/** 每个 agent 最多列几条，超出的收敛成一行「另有 N 个」。 */
const DEFAULT_MAX_ITEMS = 12;

/** 判定「还活着的后台任务」。与 dsh-jobs 的 runningJobsFor 保持同一口径。 */
const LIVE_JOB_STATUS = new Set(["running", "stopping"]);

/** 自证日志：写到 DSH_HOME/logs/remember-agents.log，任何异常都吞掉，绝不因为调试影响主流程。 */
const LOG_FILE = (() => {
  const home = process.env.DSH_HOME;
  if (typeof home === "string" && home.length > 0) return home + "\\logs\\remember-agents.log";
  try {
    return os.homedir() + "\\.dsh\\logs\\remember-agents.log";
  } catch {
    return undefined;
  }
})();
/** 日志上限 2MB：超过就只保留末尾 2000 行。provider 每步都要 trace，不裁会一直涨。 */
const LOG_MAX_BYTES = 2 * 1024 * 1024;
const LOG_KEEP_LINES = 2000;
let logRotated = false;
function rotateLogIfHuge() {
  if (logRotated || LOG_FILE === void 0) return;
  logRotated = true;
  try {
    const size = fs.statSync(LOG_FILE).size;
    if (size <= LOG_MAX_BYTES) return;
    const text = fs.readFileSync(LOG_FILE, "utf8");
    const lines = text.split("\n");
    const kept = lines.slice(Math.max(0, lines.length - LOG_KEEP_LINES)).join("\n");
    fs.writeFileSync(LOG_FILE, new Date().toISOString() + " 日志超过 " + size + " 字节，已裁剪为末尾 " + LOG_KEEP_LINES + " 行\n" + kept);
  } catch {
    /* 没有日志文件、或权限不足，都不用管 */
  }
}

function trace(line) {
  if (LOG_FILE === void 0) return;
  try {
    fs.appendFileSync(LOG_FILE, new Date().toISOString() + " " + line + "\n");
  } catch {
    /* 日志失败不影响清单 */
  }
}

/**
 * 把一条可能很长的 label 压到一行。
 * @param {unknown} value 任意 label。
 * @param {number} limit 最大字符数。
 * @returns {string} 单行、已去控制字符的 label。
 */
function oneLine(value, limit = 60) {
  const text = typeof value === "string" ? value : value === void 0 || value === null ? "" : String(value);
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= limit) return flat;
  return `${flat.slice(0, Math.max(0, limit - 1))}…`;
}

/**
 * 取 agent 的存活状态。AgentLoop 暴露 `get status()`（"idle" | "running"），
 * 其他实现可能没有这个 getter，缺省按 unknown 处理而不是崩掉整个 prompt 装配。
 * @param {object} agent 任意 agent 实例。
 * @returns {string} 状态字符串。
 */
function agentStatus(agent) {
  try {
    const status = agent?.status;
    return typeof status === "string" && status.length > 0 ? status : "unknown";
  } catch {
    return "unknown";
  }
}

/** 短 id：子智能体/任务 id 通常很长，只留前 8 位用于指认。 */
function shortId(id) {
  const text = id === void 0 || id === null ? "" : String(id);
  return text.length <= 8 ? text : text.slice(0, 8);
}

/**
 * 从存活子智能体的会话头里读取持久归属。
 *
 * 当前内核（@deepseek-ai/dsh 0.3.x）的 AgentRegistry 只有 get/list，没有 isOwnedBy。
 * 归属写在子会话创建时落下的 SessionHeader 里（dsh-subagent/src/child-agent.ts childSessionMeta）：
 * origin === "subagent"，parentSession === 直接创建者（父 agent 的 session id）。
 * 两个字段都在内存里的 child.session.header 上，isOwnedBy 被移除后它仍随对象同步可读，
 * 也不受插件热重载丢事件影响。
 *
 * @param {object} child agents.list() 里的 agent。
 * @returns {string|undefined} 直接创建者的 session id；不是子智能体或读不到时为 undefined。
 */
function durableSubagentOwner(child) {
  try {
    const header = child?.session?.header;
    if (header === void 0 || header === null) return void 0;
    if (header.origin !== "subagent") return void 0;
    const parent = header.parentSession;
    return typeof parent === "string" && parent.length > 0 ? parent : void 0;
  } catch {
    return void 0;
  }
}

/**
 * 收集「我拥有的、还活着的子智能体」。
 *
 * 判定口径（按优先级）：
 *   1. 当前内核：`child.session.header.origin === "subagent"` 且 `parentSession === agent.id`（持久归属）；
 *   2. 旧内核：`agents.isOwnedBy(child.id, agent)`（0.2.x 的注册表对象引用比对）；
 *   3. 事件兜底：`subagent/start` 记下的 `parentSessionId === agent.id`。
 * 不能用 `subagents.listChildren()`：那读的是持久化 catalog 投影，与「是否还在跑」无关。
 *
 * @param {object} ctx 插件上下文。
 * @param {object} agent 当前 agent。
 * @param {number} maxItems 每组上限。
 * @param {Map<string, object>} meta 由生命周期事件维护的 id → { provider, parentSessionId, runId } 表。
 * @returns {object[]} 行数据。
 */
function collectSubagents(ctx, agent, maxItems, meta) {
  const agents = ctx.get("agents");
  if (agents === void 0 || typeof agents.list !== "function") return [];
  let live;
  try {
    live = agents.list();
  } catch {
    return [];
  }
  if (!Array.isArray(live)) return [];
  const rows = [];
  for (const child of live) {
    if (child === void 0 || child === null || child === agent) continue;
    const id = child.id;
    if (id === void 0) continue;
    let owned = false;
    const durableOwner = durableSubagentOwner(child);
    if (durableOwner !== void 0) {
      owned = durableOwner === agent.id;
    } else {
      try {
        owned = typeof agents.isOwnedBy === "function" ? agents.isOwnedBy(id, agent) === true : false;
      } catch {
        owned = false;
      }
      if (!owned) {
        const record = meta.get(String(id));
        owned = record !== void 0 && record.parentSessionId.length > 0 && record.parentSessionId === agent.id;
      }
    }
    if (!owned) continue;
    const status = agentStatus(child);
    if (status === "idle") continue;
    rows.push({ id, provider: meta.get(String(id))?.provider ?? "", status });
    if (rows.length >= maxItems) break;
  }
  return rows;
}

/**
 * 收集「我启动的、还在跑的后台任务」。
 *
 * `ctx.jobs.list(caller)` 会连带返回 owner 为 undefined 的全局任务，这里再按 owner.id 收窄一次，
 * 保证报出来的每一条都能被 `job_output` / `job_kill` 直接指认。
 *
 * @param {object} ctx 插件上下文。
 * @param {object} agent 当前 agent。
 * @param {number} maxItems 上限。
 * @returns {object[]} 行数据。
 */
function collectJobs(ctx, agent, maxItems) {
  const jobs = ctx.get("jobs");
  if (jobs === void 0 || typeof jobs.list !== "function") return [];
  let listed;
  try {
    listed = jobs.list(agent?.id);
  } catch {
    return [];
  }
  if (!Array.isArray(listed)) return [];
  const rows = [];
  for (const job of listed) {
    if (job === void 0 || job === null) continue;
    const owner = job.owner;
    /* job view 里的 owner 是 owner.id 这个字符串（dsh-jobs-local view():586），不是 Agent 对象。 */
    const ownerId = typeof owner === "string" ? owner : owner?.id;
    if (ownerId !== agent?.id) continue;
    if (!LIVE_JOB_STATUS.has(job.status)) continue;
    rows.push({
      id: job.id,
      kind: typeof job.kind === "string" ? job.kind : "",
      label: oneLine(job.label, 60),
      status: job.status
    });
    if (rows.length >= maxItems) break;
  }
  return rows;
}

/**
 * 把两组行渲染成 runtime-context 里的一段文字。
 * 返回空串时 dsh-system-prompt 的 renderContextSections 会把整段滤掉，不留空行。
 *
 * @param {object[]} subagents 子智能体行。
 * @param {object[]} jobs 任务行。
 * @param {number} maxItems 每组上限（用于算「另有 N 个」）。
 * @param {number} totalSubagents 实际存活总数。
 * @param {number} totalJobs 实际在跑总数。
 * @returns {string} 段落正文。
 */
function render(subagents, jobs, maxItems, totalSubagents, totalJobs) {
  if (subagents.length === 0 && jobs.length === 0) return "";
  const lines = [];
  lines.push("Live work owned by you right now (recomputed at this step; this supersedes any earlier completion notice that may have been compressed away).");
  if (subagents.length > 0) {
    lines.push(`Subagents you own and that are still alive (${totalSubagents}):`);
    for (const row of subagents) {
      const tag = row.provider.length > 0 ? ` ${row.provider}` : "";
      lines.push(`- ${shortId(row.id)}${tag} — ${row.status}`);
    }
    if (totalSubagents > subagents.length) lines.push(`- …and ${totalSubagents - subagents.length} more`);
  }
  if (jobs.length > 0) {
    lines.push(`Background jobs you started and that are still in flight (${totalJobs}):`);
    for (const row of jobs) {
      const kind = row.kind.length > 0 ? `[${row.kind}] ` : "";
      const label = row.label.length > 0 ? ` "${row.label}"` : "";
      lines.push(`- ${kind}${row.id}${label} — ${row.status}`);
    }
    if (totalJobs > jobs.length) lines.push(`- …and ${totalJobs - jobs.length} more`);
  }
  const counts = [];
  if (totalSubagents > 0) counts.push(`${totalSubagents} subagent${totalSubagents === 1 ? "" : "s"}`);
  if (totalJobs > 0) counts.push(`${totalJobs} job${totalJobs === 1 ? "" : "s"}`);
  lines.push("You still have " + counts.join(" and ") + " outstanding. Do not report done until they settle.");
  lines.push("How to collect them - these tools are NOT interchangeable:");
  if (totalSubagents > 0) {
    lines.push("- Subagents: results arrive as send_message notices. Wait for those messages; do not poll. job_output / job_list only know background jobs, and list_agents only knows durable teammates (spawn_teammate). A one-shot subagent (subagent / subagent_fork / summon_expert*) appears in NEITHER, so feeding its id to job_output returns an unknown-job error. If you need an agent you can query at any time, create it with spawn_teammate instead.");
  }
  if (totalJobs > 0) {
    lines.push("- Background jobs: read results with job_output / job_list, cancel with job_kill. Their ids DO live in the job namespace.");
  }
  lines.push("- Never treat a miss from job_output or list_agents as the work being lost: for one-shot subagents those tools simply cannot see them. Just wait for the send_message notices.");
  return lines.join("\n");
}

/**
 * 注册 runtime-context provider。这是插件的全部行为。
 * @param {object} ctx 插件上下文（cordis Context）。
 * @param {object} config 插件配置。
 */
/**
 * 委托类工具名。出现任意一个，本 turn 就视为「已经派过活」，不再提示成本。
 * 与 dsh-tool-subagent / dsh-experimental-tool-agent-team / agency-agents 的工具名保持一致。
 */
const DELEGATION_TOOLS = new Set(["subagent", "subagent_fork", "spawn_teammate", "summon_expert", "summon_experts", "summon_expert_team"]);

/**
 * 一个 turn 的守卫账本。turn 是自增的（1,2,3...），靠它判断「跨 turn 了」：
 * 宿主 agent/pre-step 带 { turn, step }，step 从 1 起算但同 turn 多 step 时会继续涨，
 * 只有 turn 变化是可靠的「新回合」信号。
 */
function makeLedger() {
  return { turn: -1, chars: 0, delegated: false, warned: false, blocked: false, dispatches: 0 };
}

/** 进入新 turn 时把账本归零；同 turn 的后续 step 原样保留。 */
function resetLedger(ledger, turn) {
  if (ledger === void 0 || ledger.turn === turn) return;
  ledger.turn = turn;
  ledger.chars = 0;
  ledger.delegated = false;
  ledger.warned = false;
  ledger.blocked = false;
  ledger.dispatches = 0;
}

/**
 * 成本提示的字符阈值。取自 236 会话 1394 个 turn 的实测分布：p75 = 83556、p90 = 248095。
 * 取 80000 ≈ p73，非 PTC 模式下约 1/4 的 turn 触发。
 */
const DEFAULT_COST_THRESHOLD = 80000;

/**
 * PTC 模式的主判据：本 turn 自己调度 run_code 的次数。
 *
 * 为什么字符阈值在 PTC 下几乎失灵：run_code 内部的 tools.read / tools.grep 结果被程序消化，
 * 不进上下文，外层只回一段结论文本。所以「上下文成本」这个指标在 PTC 下一路贴地，
 * 而模型真正的病灶在别处——它一个 turn 里反复自己调度几十上百次工具，一次都不外派。
 * 实测 1592 个 turn：run_code 次数 p50=9、p70=33、p90=129、max=3147；
 * 其中「≥20 次」的 608 个 turn，委托数为 0。
 * 取 20（≈ p72）作默认值：约 1/4 的 turn 触发，且触发时已经是明确的批量自办形态。
 */
const DEFAULT_DISPATCH_THRESHOLD = 20;

/**
 * 硬拦的候选工具：只有「自己动手读外部内容」这一类会被拒，其余（写、跑、算、查状态）一律放过。
 * 理由：该分派的是读取，不是写盘——写盘必须由主控做，交出去只会制造冲突。
 */
const HARD_BLOCK_TOOLS = new Set([
  "read", "read_image", "grep", "glob", "find_files", "web_fetch", "web_search",
  "research", "platform_search", "multi_search", "advanced_search", "domain_search",
  "video_search", "cache_search",
]);

/** 轻量工具白名单：这些不算「自己扛活」，不推高调度计数。 */
const CHEAP_TOOLS = new Set([
  "todo_write", "compress", "decompress", "search_context", "acp_status",
  "validate_dsh_ui", "present", "job_output", "job_list", "working_directory",
]);

/**
 * 量一次工具返回真正会进模型上下文的字符数。
 *
 * 为什么要排除子调用：PTC 模式下 tools.read / tools.grep 这类调用跑在 run_code 程序内部，
 * 结果被程序消化、不进上下文，只有 run_code 的外层返回进上下文。把内层也算进来，
 * 数到的是「程序处理量」而不是「上下文成本」，阈值就失去意义。
 * 判定口径：rootCallId 与 callId 不等，或 parent 存在，即为子调用。
 *
 * @param {object} exec 执行记录。
 * @param {object} result 工具结果。
 * @returns {number} 字符数。
 */
function measureContextChars(exec, result) {
  if (exec === void 0 || exec === null || result === void 0 || result === null) return 0;
  if (exec.parent !== void 0) return 0;
  if (exec.rootCallId !== void 0 && exec.callId !== void 0 && exec.rootCallId !== exec.callId) return 0;
  if (result.isError === true) return 0;
  const content = result.content;
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const block of content) {
    if (block !== void 0 && block !== null && typeof block.text === "string") total += block.text.length;
  }
  return total;
}

/**
 * 生成提示正文。带具体数字，让模型能直接做成本比较；末尾给一条明确的忽略条件，避免为了凑指标去派活。
 * @param {number} chars 本 turn 已进上下文的字符数。
 * @returns {string} 提示正文。
 */
/**
 * 生成「按调度次数」触发的提示。这一版针对 PTC：讲的是「你自己串行做了 N 次」，不是「你塞了多少字符」。
 * @param {number} dispatches 本 turn 自己调度工具的轮次。
 * @returns {string} 提示正文。
 */
function dispatchNotice(dispatches) {
  return "Delegation check: this turn has run " + dispatches + " separate tool round-trips on your own and delegated none of them. Each of those waits for its own result before the next one starts. A subagent takes a whole slice of this work — read a batch of files, run a search, evaluate a subtree — inside its own context and returns only the conclusion, so several round-trips collapse into one result you read. If the next step is another batch of read / grep / scan, hand it over instead: tools.subagent({ description, prompt }). Ignore this when the remaining steps depend on each other one at a time and cannot run apart.";
}

function costNotice(chars) {
  const kiloChars = Math.round(chars / 1000);
  const kiloTokens = Math.max(1, Math.round(chars / 4 / 1000));
  return "Context cost check: this turn has already pulled about " + kiloChars + "k characters (roughly " + kiloTokens + "k tokens) of tool output into this conversation, and nothing has been delegated. A subagent reads the same material in its own context and returns only its conclusion, typically 80-95% smaller. Before the next large read, consider offloading it: tools.subagent({ description, prompt }). Ignore this when the next step genuinely needs those exact bytes in your own context.";
}

/** 隐藏来源标记：客户端把 source.kind !== "user" 的 user 消息渲染成 context 行，不进 Chat 气泡。 */
const HIDDEN_SOURCE_KIND = "remember-agents-guard";

/**
 * 把提示包装成宿主 tools/post-execute 唯一采纳的副通道格式（additionalContexts 里的一条 user 消息）。
 *
 * role 恒为 "user"：请求组装只看 role，模型一定收得到这条指令。
 * source.kind 决定 Chat 里显不显示——客户端 input-message 的 start 分支是
 * `if (event.data.source.kind !== "user") return contextMessage(...)`，而 isVisibleChatNode 会把
 * kind === "context" 的节点过滤掉。所以非 "user" 的 kind 等于「模型看得到、人看不见」，
 * 这正是 dsh-step-pause 用来做静默插入的同一条路。
 *
 * @param {string} text 提示正文。
 * @param {boolean} showInChat true = 按用户气泡显示（排查用），false = 静默。
 * @returns {object} 上下文条目。
 */
function costContextEntry(text, showInChat) {
  return Object.freeze({
    id: "remember-agents-cost-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10),
    role: "user",
    content: Object.freeze([Object.freeze({ type: "text", text })]),
    source: Object.freeze({ kind: showInChat ? "user" : HIDDEN_SOURCE_KIND }),
  });
}

export function apply(ctx, config = {}) {
  rotateLogIfHuge();
  trace("apply 进入 pid=" + process.pid + " config=" + JSON.stringify(config));
  if (ctx === void 0 || ctx.systemPrompt === void 0) {
    throw new Error("dsh-remember-agents 需要 ctx.systemPrompt（宿主没挂 system-prompt 插件？）");
  }
  if (typeof ctx.systemPrompt.context !== "function") {
    throw new Error("dsh-remember-agents 需要 ctx.systemPrompt.context()（宿主版本过旧？）");
  }

  const wantSubagents = config.subagents !== false;
  const wantJobs = config.jobs !== false;
  const maxItems = Number.isSafeInteger(config.maxItems) && config.maxItems > 0 ? config.maxItems : DEFAULT_MAX_ITEMS;
  const required = config.required !== false;
  /*
   * 成本守卫：本 turn 把多少字符塞进了上下文、又一直没派活时，在工具结果旁挂一行成本对照。
   * 默认开启；costThreshold < 0 可整体关掉（不需要改代码）。
   */
  const wantCostGuard = config.costGuard !== false && !(Number.isFinite(config.costThreshold) && config.costThreshold < 0);
  const costThreshold = Number.isFinite(config.costThreshold) && config.costThreshold > 0 ? config.costThreshold : DEFAULT_COST_THRESHOLD;
  const dispatchThreshold = Number.isFinite(config.dispatchThreshold) && config.dispatchThreshold > 0 ? config.dispatchThreshold : DEFAULT_DISPATCH_THRESHOLD;
  /* 越线后是否硬拦一次读工具。默认开；hardBlock: false 退化成纯提示。 */
  const wantHardBlock = config.hardBlock !== false;
  /*
   * 提示是否在 Chat 里显示成一条用户气泡。默认静默（false）：模型照收，人不被打断。
   * 排查时可以设 costGuardShowInChat: true 把它变回可见。
   */
  const showGuardInChat = config.costGuardShowInChat === true;

  /* 子智能体 id → { provider, parentSessionId, runId }。事件是 provider 的同步来源，也在会话头不可用时兜底归属。 */
  const meta = new Map();

  /** order 用已登记的名字取，未登记的名字 getContextOrder 返回 undefined 会直接 TypeError。 */
  const order = ctx.systemPrompt.getContextOrder?.("SUBAGENT_DELEGATION") ?? 120;

  ctx.effect(() => {
    const disposers = [];

    /* 每 turn 的成本账本。用 WeakMap 以 agent 实例为键，agent 释放即自动回收。 */
    const costState = new WeakMap();

    /*
     * 兜底账本。pipeline.createExecution 只在 exec.agent !== undefined 时才把 agent 放进执行对象，
     * 某些工具（或未来的执行器）可能不带 agent。没有兜底，守卫会静默一次都不记账——
     * 这正是「装了没反应」的典型形态，所以宁可退化成单账本，也要记账。
     */
    const FALLBACK_LEDGER_KEY = Symbol("remember-agents-fallback");
    let sawAgentlessExec = false;

    /** 取（或初始化）当前 agent 这个 turn 的账本。 */
    const ledgerFor = (agent) => {
      if (agent === void 0 || agent === null) {
        if (!sawAgentlessExec) {
          sawAgentlessExec = true;
          trace("守卫收到不带 agent 的执行，已退化为兜底账本");
        }
        let fallback = costState.get(FALLBACK_LEDGER_KEY);
        if (fallback === void 0) {
          fallback = makeLedger();
          costState.set(FALLBACK_LEDGER_KEY, fallback);
        }
        return fallback;
      }
      let ledger = costState.get(agent);
      if (ledger === void 0) {
        ledger = makeLedger();
        costState.set(agent, ledger);
      }
      return ledger;
    };

    /*
     * 新 turn 清零。用 agent/pre-step 而不是 turn/start：
     * turn/start 是 session 事件，载荷只有 { turn }，拿不到 agent 实例；
     * agent/pre-step 带 agent + step，step === 1 即本 turn 的第一个 step。
     */
    disposers.push(ctx.on("agent/pre-step", (info, next) => {
      try {
        if (!wantCostGuard) return next();
        const turn = typeof info?.turn === "number" ? info.turn : void 0;
        if (turn === void 0) return next();
        resetLedger(ledgerFor(info?.agent), turn);
        const fb = costState.get(FALLBACK_LEDGER_KEY);
        if (fb !== void 0) resetLedger(fb, turn);
      } catch (error) {
        trace("守卫清零异常 " + String(error && error.stack || error));
      }
      return next();
    }));

    /*
     * 硬拦分支：越过阈值之后，下一次「自己动手读」会被拒一次，把成本直接压到模型面前。
     *
     * 为什么需要这一层：判据写进系统提示后实测 18/18 个新会话里只有 1 个真派过活，
     * 说明「软建议」对行为没有约束力。软提示只在工具结果旁挂一行字，模型可以照读不误；
     * 而 tools/pre-execute 返回 { kind: "deny", reason } 时，pipeline.prepare() 会直接把这次调用
     * 变成 isError 的结果，模型必须换一条路走。每 turn 只拦一次（ledger.blocked 守住），
     * 且本 turn 已经派过活就永不拦，避免打断本来就该串行读的链路。
     */
    disposers.push(ctx.on("tools/pre-execute", (exec, next) => {
      try {
        if (!wantCostGuard || !wantHardBlock) return next();
        const agent = exec?.agent;
        const ledger = ledgerFor(agent);
        if (ledger === void 0 || ledger.delegated || ledger.blocked) return next();
        const name = typeof exec?.name === "string" ? exec.name : "";
        if (!HARD_BLOCK_TOOLS.has(name)) return next();
        const overChars = ledger.chars >= costThreshold;
        const overDispatches = ledger.dispatches >= dispatchThreshold;
        if (!overChars && !overDispatches) return next();
        ledger.blocked = true;
        const reason = "Delegation guard: this turn has already run " + ledger.dispatches + " tool round-trips on your own"
          + (overChars ? " and pulled about " + Math.round(ledger.chars / 1000) + "k characters into this conversation" : "")
          + ", and none of it was delegated. This one read is refused so the cost is visible instead of silent. Hand this slice to a subagent — tools.subagent({ description, prompt }) — and it will read in its own context and return only the conclusion. If this specific file must be read here, say so in one line and read it directly; the guard blocks at most one read per turn.";
        trace("硬拦触发 dispatches=" + ledger.dispatches + " chars=" + ledger.chars + " 工具=" + name);
        return { kind: "deny", reason };
      } catch (error) {
        trace("硬拦异常 " + String(error && error.stack || error));
        return next();
      }
    }));

    /*
     * 主钩子：在工具结果落定之后累加字符数，越过阈值且本 turn 还没派过活时，
     * 用 additionalContexts 挂一条提示（宿主 tools/post-execute 唯一采纳的插件副通道）。
     * 任何异常都吞掉——守卫是辅助，不许影响工具本身。
     */
    disposers.push(ctx.on("tools/post-execute", async (exec, result, next) => {
      const decision = await next();
      try {
        if (!wantCostGuard) return decision;
        if (decision !== void 0 && decision.kind === "block") return decision;
        const agent = exec?.agent;
        const ledger = ledgerFor(agent);
        if (ledger === void 0) return decision;
        const name = typeof exec?.name === "string" ? exec.name : "";
        if (DELEGATION_TOOLS.has(name)) ledger.delegated = true;
        else if (name.length > 0 && !CHEAP_TOOLS.has(name)) ledger.dispatches += 1;
        ledger.chars += measureContextChars(exec, result);
        if (ledger.delegated || ledger.warned) return decision;
        /*
         * 两条判据取先到者：字符量（非 PTC 的主要信号）与调度次数（PTC 的主要信号）。
         * 选「次数更大」的那条文案，避免提示自己说不清到底哪条越线了。
         */
        const overChars = ledger.chars >= costThreshold;
        const overDispatches = ledger.dispatches >= dispatchThreshold;
        if (!overChars && !overDispatches) return decision;
        ledger.warned = true;
        const text = overDispatches ? dispatchNotice(ledger.dispatches) : costNotice(ledger.chars);
        const entry = costContextEntry(text, showGuardInChat);
        const existing = Array.isArray(decision?.additionalContexts) ? decision.additionalContexts : [];
        trace("成本提示触发 chars=" + ledger.chars + " dispatches=" + ledger.dispatches + " 工具=" + name);
        return { ...decision, additionalContexts: [...existing, entry] };
      } catch (error) {
        trace("成本守卫异常 " + String(error && error.stack || error));
        return decision;
      }
    }));

    /*
     * 记账：让列表里能显示 provider，否则只剩一串 id；顺带留下 start 的 parentSessionId 作为归属兜底。
     * runId 用于配对：子智能体 idle 收尾后再次被唤醒会生成新的 runId，迟到的旧 end 不能抹掉新记录。
     */
    disposers.push(ctx.on("subagent/start", (info) => {
      const id = info?.id;
      if (id === void 0 || id === null) return;
      const provider = typeof info?.provider === "string" ? info.provider : "";
      const parentSessionId = typeof info?.parentSessionId === "string" ? info.parentSessionId : "";
      const runId = info?.runId === void 0 || info?.runId === null ? "" : String(info.runId);
      meta.set(String(id), { provider, parentSessionId, runId });
    }));
    disposers.push(ctx.on("subagent/end", (info) => {
      const id = info?.id;
      if (id === void 0 || id === null) return;
      const key = String(id);
      const record = meta.get(key);
      if (record === void 0) return;
      if (info?.runId !== void 0 && info?.runId !== null && record.runId.length > 0 && String(info.runId) !== record.runId) return;
      meta.delete(key);
    }));

    disposers.push(ctx.systemPrompt.context({
      name: "remember-agents:live",
      order,
      required,
      interpolate: false,
      text: (context) => {
        try {
          const agent = context?.agent;
          trace("provider 求值 agent=" + (agent?.id ?? "none") + " status=" + agentStatus(agent));
          if (agent === void 0 || agent === null) return "";
          const subagents = wantSubagents ? collectSubagents(ctx, agent, maxItems, meta) : [];
          const jobs = wantJobs ? collectJobs(ctx, agent, maxItems) : [];
          if (subagents.length === 0 && jobs.length === 0) return "";
          /* 总数要单独数一遍，才能报「另有 N 个」；collect* 已经按 maxItems 截断。 */
          const allSubagents = wantSubagents ? collectSubagents(ctx, agent, Number.MAX_SAFE_INTEGER, meta) : [];
          const allJobs = wantJobs ? collectJobs(ctx, agent, Number.MAX_SAFE_INTEGER) : [];
          const body = render(subagents, jobs, maxItems, allSubagents.length, allJobs.length);
          trace("provider 结果 subs=" + subagents.length + "/" + allSubagents.length + " jobs=" + jobs.length + "/" + allJobs.length + " chars=" + body.length);
          return body;
        } catch (error) {
          trace("provider 异常 " + String(error && error.stack || error));
          /* 清单是辅助信息：任何异常都不能打断 prompt 装配。 */
          return "";
        }
      }
    }));

    return () => {
      while (disposers.length > 0) {
        const dispose = disposers.pop();
        try {
          dispose?.();
        } catch {
          /* teardown 期间单条 disposer 失败不影响其余。 */
        }
      }
      meta.clear();
    };
  }, "dsh-remember-agents: runtime context");
  trace("context 已注册 name=remember-agents:live order=" + order + " required=" + required + " maxItems=" + maxItems);
}
