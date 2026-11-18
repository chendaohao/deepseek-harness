/**
 * Settlement reconciliation after a process restart.
 *
 * A continuable child's settlement notice is built and delivered in-process
 * when its Activation settles. When the owning process dies first — host
 * restart, crash — the child's persisted log is the only surviving account,
 * and the parent's log has no settlement notice for the lost epoch. On parent
 * resume this module's fold derives what the parent must be told, so an
 * orphaned child never reads as still-running work.
 *
 * @module @deepseek-ai/dsh-subagent/settlement-reconciliation
 */

import { foldConsumedWork } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { snapshotJsonValue, type JsonValue } from '@deepseek-ai/dsh-util-values'
// Type-only: PTC mode records a nested call's settlement as `tool/ptc-dispatch`
// rather than a `tool/result`, and the cold fold must read both carriers.
import type {} from '@deepseek-ai/dsh-tool-executor-ptc/types'
import { finalAssistantOutput } from './assistant-output.ts'
import { epochToolActivity, formatFailureDetail, stopReasonForEnding } from './lifecycle.ts'
import { STRUCTURED_OUTPUT_INSTRUCTION, STRUCTURED_OUTPUT_TOOL } from './structured.ts'
import type { ActivationTerminal } from './lifecycle.ts'

/** Match one tool call and its result without conflating reused ids across steps. */
function toolKey(turn: number, step: number, callId: string): string {
  return `${turn}:${step}:${callId}`
}

/**
 * One capture's arguments, when they describe a plain JSON object.
 * @param value - recorded `tool/call` argument text, or a PTC dispatch's argument value.
 * @returns the detached plain object, or undefined when the arguments describe anything else.
 */
function captureArguments(value: unknown): JsonValue | undefined {
  const snapshot = snapshotJsonValue(value)
  if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot)) return undefined
  return snapshot as JsonValue
}

/**
 * Recorded `tool/call` argument text as a capture value.
 * @param raw - the call's JSON argument text.
 * @returns the parsed plain object, or undefined when the text is not one.
 */
function structuredArguments(raw: string): JsonValue | undefined {
  try {
    return captureArguments(JSON.parse(raw))
  } catch (_invalidArguments) {
    return undefined
  }
}

/**
 * Recover the first accepted structured capture in request order.
 *
 * Native and PTC-mode captures commit differently, and the cold fold must
 * reproduce both. A native capture commits on its own `tool/result` and only
 * when that result reported success. A PTC-mode capture is a nested dispatch:
 * it settles first, and the enclosing `run_code` execution's own result then
 * decides whether the program's effects stand. Accepting the dispatch alone
 * would credit a child whose program failed afterwards with a result it never
 * produced.
 * @param events - the accounting epoch's own events.
 * @returns the committed value, or undefined when the epoch accepted none.
 */
function coldStructured(events: readonly SessionEvent[]): JsonValue | undefined {
  const pending = new Map<string, JsonValue>()
  /** Open native calls by adapter id; the value includes the call's turn and step. */
  const activeCalls = new Map<string, string>()
  /** Nested captures awaiting their exact enclosing program result. */
  const nested = new Map<string, JsonValue[]>()
  let captured: JsonValue | undefined
  for (const event of events) {
    switch (event.type) {
      case 'tool/call': {
        const key = toolKey(event.data.turn, event.data.step, event.data.callId)
        activeCalls.set(event.data.callId, key)
        if (event.data.name !== STRUCTURED_OUTPUT_TOOL) break
        const value = structuredArguments(event.data.arguments)
        if (value !== undefined) pending.set(key, value)
        break
      }
      case 'tool/ptc-dispatch': {
        if (event.data.name !== STRUCTURED_OUTPUT_TOOL || event.data.isError) break
        const parentKey = activeCalls.get(event.data.parentCallId)
        if (parentKey === undefined) break
        const value = captureArguments(event.data.arguments)
        if (value === undefined) break
        const candidates = nested.get(parentKey)
        if (candidates === undefined) nested.set(parentKey, [value])
        else candidates.push(value)
        break
      }
      case 'tool/result': {
        const callId = event.data.message.toolCallId
        const key = toolKey(event.data.turn, event.data.step, callId)
        const isError = event.data.message.isError === true
        if (activeCalls.get(callId) === key) {
          activeCalls.delete(callId)
          const candidates = nested.get(key)
          nested.delete(key)
          // A missing outcome means the enclosing program never committed a
          // result, so its nested capture was never durable either.
          if (!isError && captured === undefined && candidates !== undefined) captured = candidates[0]
        }
        const value = pending.get(key)
        pending.delete(key)
        if (value !== undefined && !isError && captured === undefined) captured = value
        break
      }
      default:
        break
    }
  }
  return captured
}

/** Whether durable request evidence proves this epoch requested structured output. */
function structuredRunRequested(events: readonly SessionEvent[]): boolean {
  return events.some((event) => {
    // Native mode publishes the capture tool in the request's tool catalog.
    if (event.type === 'request/header') {
      return event.data.header.tools?.some(tool => tool.name === STRUCTURED_OUTPUT_TOOL) === true
    }
    // Pure PTC publishes only run_code in that catalog. Its durable system
    // prompt carries the scoped capture instruction and ToolArgsMap instead.
    if (event.type === 'system/message') {
      return event.data.message.content.some(block =>
        block.type === 'text' && block.text.includes(STRUCTURED_OUTPUT_INSTRUCTION))
    }
    return false
  })
}

/**
 * The child's own events belonging to the epoch that can still owe a notice.
 *
 * A cold resume restores the stored log through `Session.fromRestore`, which
 * appends `session/end-seed` to that log before the resumed loop can open a
 * turn. Each marker is a durable epoch boundary written by the child itself, so
 * the epoch owning the log's last `turn/start` is the newest one that did work,
 * and it runs from just after the preceding marker to the log's end.
 *
 * A resume that never ran therefore leaves that last `turn/start` inside the
 * previous epoch, which is the one still owed a notice: the process may have
 * died between the child's last event and delivery. Reporting it cannot repeat
 * itself, because the parent's own notice covers the child's last event time;
 * skipping it would lose the account silently. A child that never opened a turn
 * at all holds no epoch to report, and earns no notice.
 * @param events - the child's own log, inherited fork prefix excluded.
 * @returns the epoch's events, or an empty slice when no epoch opened a turn.
 */
export function finalColdEpoch(events: readonly SessionEvent[]): readonly SessionEvent[] {
  let lastStart = -1
  for (let index = 0; index < events.length; index += 1) {
    if (events[index]?.type === 'turn/start') lastStart = index
  }
  if (lastStart < 0) return []
  let epochStart = 0
  for (let index = lastStart - 1; index >= 0; index -= 1) {
    if (events[index]?.type === 'session/end-seed') {
      epochStart = index + 1
      break
    }
  }
  // A trailing marker belongs to a resume that never ran, and its later time
  // would put this epoch past any notice the parent already holds for it.
  let epochEnd = events.length
  for (let index = lastStart + 1; index < events.length; index += 1) {
    if (events[index]?.type === 'session/end-seed') {
      epochEnd = index
      break
    }
  }
  return events.slice(epochStart, epochEnd)
}

/**
 * Derive the settlement account of a persisted child epoch whose owning
 * process ended without delivering one.
 *
 * Which turn accounts for the epoch is {@link foldConsumedWork}'s answer, the
 * same fold the live `epochStopReason` reads, and {@link stopReasonForEnding}
 * maps it, so a cold account cannot disagree with the one the same log would
 * have produced while live. The fold accounts only turns that entered a step or
 * claimed input, so an epoch whose single turn was rejected before either reads
 * as no account at all; its own last closed `turn/end` then names the ending.
 * The unrun-work flag reaches the mapping only for a clean or absent ending, so
 * input that arrived after a recorded failure, ceiling, cancellation, or
 * refusal never converts that ending into a cancellation.
 * @param events - the child's final epoch events (see {@link finalColdEpoch}).
 * @returns the terminal account to deliver, or `undefined` when the epoch holds
 *   no events and therefore nothing to account for.
 */
export function coldSettlementTerminal(events: readonly SessionEvent[]): ActivationTerminal | undefined {
  if (events.length === 0) return undefined
  let open = false
  let opened = false
  let closed: SessionEvent<'turn/end'> | undefined
  let unrunInput = false
  for (const event of events) {
    switch (event.type) {
      case 'turn/start':
        open = true
        opened = true
        // A later turn owns the previously pending input from here onward. Its
        // own claim and ending now decide whether that work ran or failed.
        unrunInput = false
        break
      case 'turn/end':
        open = false
        closed = event
        break
      case 'agent/inbox/spliced':
        // A claim splice (removedCount set) is the loop reading its inbox, not
        // new work; only an insertion after every closed turn is unrun input.
        if (event.data.removedCount === undefined && event.data.inserted.length > 0 && closed !== undefined && !open) {
          unrunInput = true
        }
        break
      default:
        break
    }
  }
  const output = finalAssistantOutput(events)
  const activity = epochToolActivity(events)
  const structured = coldStructured(events)
  const suffix = {
    ...output === undefined ? {} : { output },
    ...activity.toolNames.length === 0 ? {} : { toolNames: activity.toolNames },
    ...activity.attemptedToolNames.length === 0 ? {} : { attemptedToolNames: activity.attemptedToolNames },
    ...structured === undefined ? {} : { structured },
  }
  // A turn still open at the log's end, and an epoch that never opened one,
  // both mean the process died holding work no turn accounted for. Neither
  // names a canceller, so the notice reports the stop without inventing one.
  if (open || !opened) return { stopReason: 'aborted', ...suffix }
  const { end, droppedUnrun } = foldConsumedWork(events)
  const reason = end?.data.reason ?? closed?.data.reason
  const mappedStopReason = stopReasonForEnding(reason, droppedUnrun || unrunInput)
  // Live capture treats a clean structured run without an accepted capture as
  // an error. The request's durable tool/prompt evidence recovers that same
  // obligation without persisting the per-activation outputSchema separately.
  const stopReason = mappedStopReason === 'completed'
    && structured === undefined && structuredRunRequested(events)
    ? 'error'
    : mappedStopReason
  if (reason?.kind === 'error') {
    return {
      stopReason,
      diagnostic: formatFailureDetail(reason.error),
      failure: reason.error,
      ...suffix,
    }
  }
  // A restored log closes an orphaned turn with a synthetic `interrupted`
  // ending; that epoch died rather than being cancelled by anyone.
  return reason?.kind === 'aborted'
    ? { stopReason, abortCause: reason.reason, ...suffix }
    : { stopReason, ...suffix }
}

/**
 * Whether the parent log already carries a settlement notice covering the
 * child's current last event.
 * @param parentEvents - the parent's own event list.
 * @param childId - durable child the notice would name.
 * @param childLastEventTime - time of the child's latest own event.
 * @returns true when a later-or-simultaneous settlement notice exists.
 */
export function settlementNoticeCovers(
  parentEvents: readonly SessionEvent[],
  childId: string,
  childLastEventTime: number,
): boolean {
  return parentEvents.some(event => event.type === 'user/message'
    && event.data.source.kind === 'subagent-settled'
    && event.data.source.senderSessionId === childId
    && event.time >= childLastEventTime)
}
