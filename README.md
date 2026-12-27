# dsh-remember-agents

让模型在每一步都能看到当前仍活着的子智能体与运行中的后台任务，并向模型提供可选的上下文成本提示与只读工具保护。

## 功能

- 注册 `ctx.systemPrompt.context()` provider，每一步重新计算运行上下文片段。
- 空闲时返回空文本，该提示段自动从上下文中消失，不占用常规 token。
- 子智能体：显示由当前 agent 直接创建、仍存活且状态不是 `idle` 的条目。
- 后台任务：显示由当前 agent 启动且处于运行或停止中状态的任务。
- 上下文成本提示：按每轮工具调度次数或进入上下文的字符数触发，任一超过阈值即提示，每轮最多一次；已经派发过子智能体则全程静默。
- 只读工具硬拦：达到阈值后，仅对下一次读类工具调用生效，写盘、命令执行和状态查询不受影响。

## 配置

配置写在 `cordis.patch.yml`：

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| subagents | true | 是否报告子智能体 |
| jobs | true | 是否报告后台任务 |
| maxItems | 12 | 每组最多显示条数 |
| required | true | 即使宿主关闭 runtime context 也注入 |
| costGuard | true | 是否开启上下文成本提示 |
| dispatchThreshold | 20 | 每轮工具调度次数阈值 |
| costThreshold | 80000 | 每轮进入上下文的字符数阈值 |
| hardBlock | true | 是否启用只读工具保护 |
| costGuardShowInChat | false | 提示是否在聊天区可见 |

提示以用户角色消息注入，但使用单独来源标记，客户端通常按上下文行过滤，不打断会话。将 `costGuardShowInChat` 设为 true 可在排障时查看原文。

## 目录结构

```text
dsh-remember-agents/
├─ host/index.js      上下文 provider 与成本提示逻辑
├─ cordis.patch.yml   插件注册与配置
├─ test/               单元测试与当前内核契约检查
├─ INSTALL.md         安装说明
├─ package.json
└─ README.md
```

## 环境要求

- DeepSeek Harness 0.4.0-rc.1 及以上（`engines.dsh: ^0.4.0-rc.1`）；当前版本在 0.4.0-rc.1（Cordis 4.3.0）上验证，契约测试 10/10 通过。旧内核请使用 0.2.x。
- 无额外依赖，无 client bundle。

### 子智能体归属（0.2.3）

0.3.0 仅做 0.4.0-rc.1 兼容声明与回归（`engines.dsh`、README、`test/contract-current-kernel.mjs` 对运行中内核的检查方式），`host/index.js` 无改动；0.4.0-rc.1 的 `ctx.agents`、`agent/pre-step`、`subagent/start|end`、`ctx.systemPrompt.context`、`tools/pre-execute|post-execute`、`ctx.jobs.list(caller)` 契约全部保持。

0.3.x 内核的 `AgentRegistry` 只暴露 `get(id)` 与 `list()`，已移除旧版 `isOwnedBy(id, owner)`；继续只调用它会让子智能体清单恒为空。0.2.3 改为优先读取存活子智能体会话头里的持久归属：`child.session.header.origin === "subagent"` 且 `parentSession === 当前 agent.id`。旧内核没有该会话头时回退到 `agents.isOwnedBy`，再回退到 `subagent/start` 事件的 `parentSessionId`（`end` 按 `runId` 配对，避免迟到的旧结束事件抹掉新记录）。

0.2.2 同时修正了清单尾部的收集指引：明确 `job_output` / `job_list` 只认后台任务、`list_agents` 只认持久队友，一次性子智能体的结果只通过 `send_message` 通知送达，不能拿 job 工具轮询。

## 测试

```bash
node --test test/host.test.mjs
node test/contract-current-kernel.mjs
# 当前内核不在默认安装位置时：
DSH_KERNEL_DIR="<node_modules>/@deepseek-ai/dsh" node test/contract-current-kernel.mjs
```

契约脚本只读已安装内核源码与 `package.json`，核对版本范围、服务名、事件载荷、`SessionHeader` 与工具钩子形状。

## 安装

按 DSH 插件常规方式把目录加入 desktop profile 的本地依赖并列入 bundle，重启宿主。若需修改配置，请直接编辑 `cordis.patch.yml`。

## 许可

MIT，见 LICENSE。
