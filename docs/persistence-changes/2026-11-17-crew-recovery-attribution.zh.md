---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-17-crew-recovery-attribution

[English](2026-11-17-crew-recovery-attribution.md) | 中文

## 概述

为子代理结算通知加入可选的失败、角色、路由、结构化结果、成功工具与可能已派发工具的活动归因，并新增两个仅写入日志的 Crew 恢复事件：角色预检失败记录，以及确认某角色当前默认路由可继续使用的显式确认。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-11-17-crew-recovery-attribution
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-05-timeline-priority-notice"
    after: "e2e271d01e35676be6c07a93c819120e61d8f88da102bede9f0ee8df6b189bd6"
    decision: same-version
  - root: "event:crew/route-confirmed"
    previous: null
    after: "1ba6b3c6aca978fd441fa16fd56f534c93ba351ec889b93f414e1b68527cb2cc"
    decision: same-version
  - root: "event:crew/route-failed"
    previous: null
    after: "2f13a6635f5450e312e43498921f04f69f62088245b8f043db51f6d08a56b844"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-05-timeline-priority-notice"
    after: "ba7f494dfb85403828b8b0951d4860472f14e254eb0b6b2977a2d6879f5d3e58"
    decision: same-version
  - root: "event:notify-hooks/summary-request"
    previous: "2026-10-26-attribution-source-kinds"
    after: "85cd61ad91b68bf1a68c7080bb6bf8a60c78a9bdff1912a8284b2937f3d40263"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-05-timeline-priority-notice"
    after: "3ffa4750902bc01d526cb34cf00359dd02b423af1fedc233f94a02591f57440f"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-05-timeline-priority-notice"
    after: "20ce013cb38be38d305bbe5d2a707db4672228ed957191e914bda778159f1bfb"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

历史结算通知可以省略新增字段，仍然有效；读取器不会根据英文文本推断归因。这些字段在两个方向上都是可选的；不实现恢复策略的消费方继续以已有 source 身份与内容为准。`event:agent/inbox/spliced`、`event:developer/message`、`event:session/title-llm-request` 与 `event:notify-hooks/summary-request` 携带当前 `MessageSource` 状态：`SubagentSettledMessageSource` 的六个可选字段（`agentPreset`、`modelRoute`、`failure`、`structured`、`toolNames`、`attemptedToolNames`）、`timeline-priority`，以及 `2026-11-05-timeline-priority-notice` 未携带的 `codegraph-instructions` 与 `max-tokens-recovery` 归因种类——该记录的 after schema 来自时间线分支，早于这两个种类。每个新增种类都是仅归因的：未知种类及其 JSON 元数据可在缺少生产者时被读取，不附带校验、回放或授权要求。`event:session/title-llm-request` 经其 `messages[]` 的 `Message` 联合接收这些变化，`event:notify-hooks/summary-request` 经同一联合接收：`Message` 的五个角色变体不变，未声明某种类的读取方保留已记录的内容与形式，并对该未知 source 种类向下透传，因为 `MessageSource` 可合并扩展，且 `validateStoredEvents` 按事件类型而非来源判别式拒绝。两个 Crew 事件仅写入日志：它们不携带模型可见内容，也没有 surface operation，且均未标记 `ignorable`。未声明这些事件类型的读取方会经 `validateStoredEvents` 拒绝它们：任何不在 `KNOWN_SESSION_EVENT_TYPES` 中且未带 `ignorable: true` 的事件类型都会抛出 `SessionFormatUnsupportedError`，且发生在该读取方解释、回放、变更或恢复该会话之前。`crew/route-failed` 记录某角色尝试使用但失败的路由；`crew/route-confirmed` 记录用户接受该角色当前默认路由不变，这是未记录任何组合的会话唯一的恢复途径——此时 `replaceRole` 没有可编辑的路由。`crewRecovery` 投影在任一事件上清除该角色的 block。`routeAllows()` 把记录中为 `undefined` 的 effort 视为只放行 provider 与 model 不同的路由，因此读取方无法仅靠匹配 provider 与 model 恢复失败的组合；用户要么切换 provider 或 model，要么显式确认默认路由。这个方向只会让恢复更严格，未记录 effort 的历史通知不会因此获得它原本没有的许可。`crew/route-failed.route.reasoningEffort` 为可选，是因为未解析出 effort 的预检无法在不编造数值的情况下上报它，而编造会放行同 provider、同 model 但 effort 不同的路由。不需要迁移，也不需要提升 Session 版本。

<a id="verification"></a>
## 验证

`pnpm run verify-persistence-changes` 报告 `persistence changes: 75 roots match 31 history records.` `pnpm run verify-translation-pairing` 报告 `1385 pair(s) checked across all in-scope documentation, all consistent.` 本记录尚未声明测试运行：子代理、tool-subagent、Crew 与 ui-agent-preset 的定向 Vitest 套件尚未针对本次改动运行，因此此处不记录测试条数或 `build:check` 结果。

<a id="dev-note"></a>
## 开发备注

无。
