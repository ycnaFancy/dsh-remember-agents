# 安装（desktop profile）

本插件是 DSH 本地 bundle 插件，装法与其他本地插件一致：**profile 的 `package.json` 登记 file: 依赖 + 追加进 `dsh.profile.bundles`**，不要用 `dsh plugin add`。

## 1. 登记依赖

编辑 `<DSH_HOME>\profiles\desktop\package.json`：

```json
"dependencies": {
  "dsh-remember-agents": "file:<WORKSPACE>/dsh-remember-agents"
},
"dsh": {
  "profile": {
    "bundles": [
      "dsh-remember-agents"
    ]
  }
}
```

## 2. 安装依赖

profile 目录自带 `pnpm-workspace.yaml`（`nodeLinker: hoisted`、`autoInstallPeers: false`），用它自己的 pnpm 跑 install：

```powershell
cd <DSH_HOME>\profiles\desktop
& '<DSH_HOME>\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe' `
  '<DSH_HOME>\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.mjs' install
```

## 3. 重启宿主（必须）

插件在宿主启动时加载，改完代码或新增 bundle 后**必须重启 DeepSeek Harness** 才生效。

注意一个坑：`pnpm install` 对 `file:` 依赖做的是**目录拷贝**，不是软链接。所以后改源码不会自动进 `node_modules`，需要重新 install 或手工覆盖：

```powershell
Copy-Item '<WORKSPACE>\dsh-remember-agents\host\index.js' `
  '<DSH_HOME>\profiles\desktop\node_modules\dsh-remember-agents\host\index.js' -Force
```

## 4. 验证

重启后，只要还有后台任务在跑或子智能体没结束，runtime-context 里会出现：

```
Live work owned by you right now (recomputed at this step; this supersedes any earlier
completion notice that may have been compressed away).
Subagents you own and that are still alive (1):
- child-xxxx — running
Background jobs you started and that are still in flight (1):
- [bash] job-xxxx "run tests" — running
You still have 1 subagent and 1 job outstanding. Do not report done until they settle.
How to collect them - these tools are NOT interchangeable:
- Subagents: results arrive as send_message notices. Wait for those messages; do not poll. job_output / job_list only know background jobs, and list_agents only knows durable teammates (spawn_teammate). A one-shot subagent (subagent / subagent_fork / summon_expert*) appears in NEITHER, so feeding its id to job_output returns an unknown-job error. If you need an agent you can query at any time, create it with spawn_teammate instead.
- Background jobs: read results with job_output / job_list, cancel with job_kill. Their ids DO live in the job namespace.
- Never treat a miss from job_output or list_agents as the work being lost: for one-shot subagents those tools simply cannot see them. Just wait for the send_message notices.
```

什么都不在跑时，这一段整段消失，不占 token。

快速自检：开一个后台任务（`Start-Sleep -Seconds 300`），看下一步的 runtime-context 有没有它。

子智能体清单一行为空时先看版本：0.2.3 起以 `child.session.header`（`origin: "subagent"` + `parentSession`）判定归属，适配已移除 `agents.isOwnedBy` 的 DSH 0.3.x；缺会话头的旧内核仍回退 `isOwnedBy` 与 `subagent/start` 事件记录。

## 4.5 提示是静默的（0.2.1 起）

保护的提示不会再在 Chat 里冒成一条用户气泡。`role` 仍是 `user`（模型照收），但 `source.kind`
是 `remember-agents-guard`，客户端把非 `user` 的 user 消息归成 context 行并过滤掉 —— 与
`dsh-step-pause` 的静默插入同一条路。

想临时看见原文，`cordis.patch.yml` 里设 `costGuardShowInChat: true` 再重启。

判断是否生效：提示触发时 Chat 里**不该**出现气泡；同时 `remember-agents.log` 里仍有
`成本提示触发 chars=… dispatches=… 工具=…` 那一行。日志有、气泡无 = 正确。

## 5. 上下文成本提示怎么验证（0.2.0 起）

保护不产生 UI，只写日志、只在越线时挂一条提示 / 保护一次读。验证三处：

**① 确认加载**：`<DSH_HOME>\logs\remember-agents.log` 里应有

```
apply 进入 pid=xxxxx config={"subagents":true,...,"costGuard":true,"dispatchThreshold":20,"costThreshold":80000,"hardBlock":true}
context 已注册 name=remember-agents:live order=120 required=true maxItems=12
```

config 里没有 `costGuard` 说明跑的是旧代码（`node_modules` 里没覆盖成功）。

**② 确认触发**：让模型在一个 turn 里连续跑 20 次以上工具（读文件 / grep / web_fetch 都算，
`todo_write` / `compress` 这类轻量工具不算）。日志会出现

```
成本提示触发 chars=xxxx dispatches=21 工具=read
硬拦触发 dispatches=21 chars=xxxx 工具=grep
```

模型侧可见效果：工具结果旁多一条 `Delegation check: this turn has run 21 separate tool round-trips...`，
随后那一次读类工具返回 `Error: Delegation guard: ...`。
**这条提示在 Chat 里看不到**（静默注入，见 §4.5）——只有模型读得到，日志里有记录。

**③ 确认不误伤**：写盘（write / edit）、跑命令（pwsh）、查状态（job_output / todo_write）永远不被保护；
本 turn 已经 `tools.subagent(...)` 派过活的，全程静默。

**调参**：`cordis.patch.yml` 里 `dispatchThreshold`（次数，PTC 主判据）、`costThreshold`（字符，非 PTC 主判据，
设负数整条关掉）、`hardBlock: false` 退回「只提示不保护」。

## 6. 卸载

从 `dependencies` 与 `dsh.profile.bundles` 里删掉，再跑一次 `pnpm install`，重启宿主。
