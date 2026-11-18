---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-17-crew-recovery-attribution

English | [中文](2026-11-17-crew-recovery-attribution.zh.md)

## Summary

Adds optional failure, role, route, structured-result, successful-tool, and possibly dispatched tool attribution to subagent settlement notices, plus two log-only Crew recovery events: a role preflight-failure record and an explicit confirmation that a role's current default route stays usable.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Historical settlement notices omit the new fields and remain valid; readers do not infer attribution from English text. The fields are optional in both directions, and existing source identity and content remain authoritative for consumers that do not implement recovery. `event:agent/inbox/spliced`, `event:developer/message`, `event:session/title-llm-request`, and `event:notify-hooks/summary-request` carry the current `MessageSource` state: the six optional `SubagentSettledMessageSource` fields (`agentPreset`, `modelRoute`, `failure`, `structured`, `toolNames`, `attemptedToolNames`), `timeline-priority`, and the `codegraph-instructions` and `max-tokens-recovery` attribution kinds that `2026-11-05-timeline-priority-notice` does not carry because that record's after schemas come from the Timeline branch, which predates both kinds. Every added kind is attribution-only: an unknown kind and its JSON metadata survive reading without the producer, imposing no validation, replay, or authority requirement. `event:session/title-llm-request` receives these changes through its `messages[]` `Message` union and `event:notify-hooks/summary-request` through the same union: the five `Message` role variants are unchanged, and a reader that does not declare a kind keeps the recorded content and form and falls through the unknown source kind, because `MessageSource` is merge-extensible and `validateStoredEvents` refuses on event type rather than on source discriminator. Both Crew events are log-only: they carry no model-visible content and no surface operation, and neither is marked `ignorable`. A reader that does not declare these event types refuses them through `validateStoredEvents`, which raises `SessionFormatUnsupportedError` for any event type outside `KNOWN_SESSION_EVENT_TYPES` without `ignorable: true`, before that reader interprets, replays, mutates, or recovers the session. `crew/route-failed` records the route a role attempted and failed to use; `crew/route-confirmed` records that the user accepts the role's current default route unchanged, which is the only recovery for a session that recorded no combination, where `replaceRole` has no routes to edit. The `crewRecovery` projection clears that role's block on either event. `routeAllows()` treats a recorded effort of `undefined` as admitting only a route whose provider and model differ, so a reader cannot resume the failed combination by matching provider and model alone; the user either switches provider or model, or confirms the default route explicitly. This direction only makes recovery stricter, so a historical notice without a recorded effort never gains permission it did not have. `crew/route-failed.route.reasoningEffort` is optional because a preflight that resolved no effort cannot report one without inventing a value that would admit a same-provider, same-model route with a different effort. No migration or Session version bump is required.

<a id="verification"></a>
## Verification

`pnpm run verify-persistence-changes` reports `persistence changes: 75 roots match 31 history records.` `pnpm run verify-translation-pairing` reports `1385 pair(s) checked across all in-scope documentation, all consistent.` This record does not claim a test run: the focused Vitest suites for the subagent, tool-subagent, Crew, and ui-agent-preset owners have not been run against this change, so no test counts or `build:check` results are recorded here.

<a id="dev-note"></a>
## Dev Note

None.
