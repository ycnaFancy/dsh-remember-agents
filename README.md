# dsh-remember-agents

让模型在每一步都能看到当前仍活着的子智能体与运行中的后台任务，并向模型提供可选的上下文成本提示与只读工具保护。

## 功能

- 注册 `ctx.systemPrompt.context()` provider，每一步重新计算运行上下文片段。
- 空闲时返回空文本，该提示段自动从上下文中消失，不占用常规 token。
- 子智能体：显示由当前 agent 拥有、状态为运行或可续聊的条目；空闲条目单列。
- 后台任务：显示由当前 agent 启动且处于运行或停止中状态的任务。
- 上下文成本提示：按每轮工具调度次数或进入上下文的字符数触发，任一超过阈值即提示，每轮最多一次；已经派发过子智能体则全程静默。
- 只读工具保护：达到阈值后，仅对下一次读类工具调用生效，写盘、命令执行和状态查询不受影响。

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
├─ INSTALL.md         安装说明
├─ package.json
└─ README.md
```

## 环境要求

- DeepSeek Harness 0.2.1-rc.2 及以上。
- 无额外依赖，无 client bundle。

## 安装

按 DSH 插件常规方式把目录加入 desktop profile 的本地依赖并列入 bundle，重启宿主。若需修改配置，请直接编辑 `cordis.patch.yml`。

## 许可

MIT，见 LICENSE。
