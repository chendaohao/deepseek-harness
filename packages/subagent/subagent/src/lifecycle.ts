/**
 * Contained lifecycle notifications for subagents.
 *
 * The service owns scoped dispatch and listener containment; the manager
 * supplies event payloads from each activation.
 *
 * @module @deepseek-ai/dsh-subagent/lifecycle
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, LlmFailure } from '@deepseek-ai/dsh-llm'
import { foldConsumedWork } from '@deepseek-ai/dsh-agent'
import { renderThrown } from '@deepseek-ai/dsh-util-values'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { TurnEndCancelCause, TurnEndReason } from '@deepseek-ai/dsh-session'
// Type-only: PTC mode records every nested tool settlement as `tool/ptc-dispatch`
// instead of a `tool/result`, and an epoch's activity must see both.
import type {} from '@deepseek-ai/dsh-tool-executor-ptc/types'
import type { SubagentResult, SubagentRunEndInfo, SubagentRunInfo, TurnBudgetReport } from './types.ts'

/**
 * How one Activation's residency epoch ended, as both the terminal lifecycle
 * edge and the manager's own parent delivery report it.
 */
export interface ActivationTerminal {
  /** Why this epoch's last ordinary turn ended, or `error` when teardown failed. */
  readonly stopReason: SubagentResult['stopReason']
  /** The epoch's final assistant content, absent when it produced none or failed. */
  readonly output?: readonly ContentBlock[]
  /** Tool names with a non-error result in the epoch, unique in first-result order. */
  readonly toolNames?: string[] | undefined
  /** Tool names that reached dispatch or whose outcome is unknown, unique in first-recorded order. */
  readonly attemptedToolNames?: string[] | undefined
  /** Accepted structured result recovered from the epoch, when one exists. */
  readonly structured?: unknown
  /**
   * How the epoch's last consumed turn spent its output budget, absent when it
   * ran no turn. A delegating model cannot read the child's transcript, so a
   * child that burned its ceiling on a single reasoning block is otherwise
   * indistinguishable from one that ran out of context — and a re-delegation
   * based on the wrong diagnosis repeats the same death.
   *
   * Consumed by the parent's settlement notice, not published on the
   * `subagent/end` edge: {@link ActivationObserver.settle} forwards only the
   * stop reason and final output. A listener can already route on
   * `stopReason === 'max-tokens'`; publishing this report there would widen the
   * event for a consumer that does not exist.
   */
  readonly budget?: TurnBudgetReport
  /**
   * Failure detail for a `stopReason: 'error'` epoch — the child's own recorded
   * failure, or a cold fold of it. A parent that reads only "failed before it
   * finished" cannot tell an upstream queue rejection from an exhausted quota or
   * a broken transport, and re-delegates with the wrong constraint.
   */
  readonly diagnostic?: string
  /** Structured model-request failure behind {@link diagnostic}, when one was recorded. */
  readonly failure?: LlmFailure
  /**
   * Who cancelled the epoch's last consumed turn, absent for any other ending.
   * Carried to the parent's settlement notice so a person who typed into the
   * child's own session is not mistaken for the delegating side's own stop.
   */
  readonly abortCause?: TurnEndCancelCause
}

/**
 * Lifecycle observer for one Activation's residency epoch, so continuable
 * children emit the same start/end pair as the managed execution. Package-private:
 * the continuation manager is the only consumer, and its call ordering is an
 * in-package contract rather than a published extension point.
 */
export interface ActivationObserver {
  /**
   * Publish the start edge once the epoch is resident.
   * @param child - the resident local Agent, or undefined for an external execution.
   */
  start(child?: Agent): void
  /**
   * Publish the terminal edge exactly once, pairing this epoch's {@link start},
   * after the disposal outcome is known. Called only for a resident epoch: a
   * failure before residency publishes no edge, because inventing one would
   * report a lifecycle the child never had.
   * @param result - the captured result, with teardown failures applied.
   */
  settle(result: SubagentResult): void
}

/**
 * The contained lifecycle-edge publisher. Scoped dispatch keys its carrier by
 * the exact service instance, whose own context filter composes into the
 * carrier; a narrowed stand-in would silently change scope filtering.
 */
export type LifecycleEmitter = {
  (name: 'subagent/start', info: SubagentRunInfo, parent: Agent): void
  (name: 'subagent/end', info: SubagentRunEndInfo, parent: Agent): void
  (name: 'subagent/provider-removed', info: string): void
}

/**
 * Build the contained lifecycle emitter this seam publishes every edge through.
 * Every listener is independently contained: a synchronous throw or a rejected
 * returned promise is logged without starving peer listeners, changing the run,
 * or — for provider removal, which fires from a disposer — breaking teardown.
 * @param ctx - the service's own context, owning dispatch and the logger.
 * @param carrier - resolve the scoped dispatch carrier for one subagent tree root.
 * @returns the emitter the manager and provider registry publish through.
 */
export function createLifecycleEmitter(
  ctx: Context,
  carrier: (parent: Agent) => object,
): LifecycleEmitter {
  return (
    name: 'subagent/start' | 'subagent/end' | 'subagent/provider-removed',
    info: SubagentRunInfo | SubagentRunEndInfo | string,
    parent?: Agent,
  ): void => {
    const dispatchArgs: unknown[] = parent === undefined
      ? [name, info]
      : [carrier(parent), name, info]
    for (const callback of ctx.events.dispatch('emit', dispatchArgs)) {
      try {
        const returned: unknown = callback(info)
        void Promise.resolve(returned).catch((error: unknown) => {
          ctx.logger.warn(`subagent: ${name} listener rejected: ${renderThrown(error)}`)
        })
      } catch (error: unknown) {
        ctx.logger.warn(`subagent: ${name} listener threw: ${renderThrown(error)}`)
      }
    }
  }
}

/** Whether a failed result can rule out every dispatch of its tool body. */
function definitelyNotDispatched(code: string | undefined): boolean {
  return code === 'INVALID_ARGS'
    || code === 'TOOL_NOT_STARTED'
    || code === 'ABORTED_BEFORE_DISPATCH'
    || code === 'APPROVAL_REJECTED'
    || code === 'APPROVAL_CANCELLED'
    || code === 'APPROVAL_UNAVAILABLE'
}

/**
 * Fold successful and possibly dispatched tool activity in one epoch.
 *
 * A recorded call without a result remains attempted: process loss cannot prove
 * that its body did not run. Only the structured pre-dispatch failures excluded
 * by {@link definitelyNotDispatched} remove a settled call from that account.
 * PTC starts and settlements carry the same evidence for nested tools.
 * @param events - this epoch's own event suffix.
 * @returns successful names in first-result order and attempted names in first-recorded order, each unique.
 */
export function epochToolActivity(events: readonly SessionEvent[]): {
  toolNames: string[]
  attemptedToolNames: string[]
} {
  const pending = new Map<string, string>()
  const pendingPtc = new Map<string, string>()
  const toolNames: string[] = []
  const attemptedToolNames: string[] = []
  const settled = new Set<string>()
  const attempted = new Set<string>()
  const record = (names: string[], seen: Set<string>, name: string): void => {
    if (seen.has(name)) return
    seen.add(name)
    names.push(name)
  }
  for (const event of events) {
    switch (event.type) {
      case 'tool/call':
        pending.set(`${event.data.turn}:${event.data.step}:${event.data.callId}`, event.data.name)
        break
      case 'tool/result': {
        const key = `${event.data.turn}:${event.data.step}:${event.data.message.toolCallId}`
        const name = pending.get(key)
        pending.delete(key)
        if (name === undefined) break
        const isError = event.data.message.isError === true
        if (!isError || !definitelyNotDispatched(event.data.error?.code)) {
          record(attemptedToolNames, attempted, name)
        }
        if (!isError) record(toolNames, settled, name)
        break
      }
      case 'tool/ptc-dispatch-start':
        pendingPtc.set(event.data.subCallId, event.data.name)
        break
      case 'tool/ptc-dispatch':
        pendingPtc.delete(event.data.subCallId)
        if (!event.data.isError || !definitelyNotDispatched(event.data.error?.code)) {
          record(attemptedToolNames, attempted, event.data.name)
        }
        if (!event.data.isError) record(toolNames, settled, event.data.name)
        break
      default:
        break
    }
  }
  for (const name of pending.values()) record(attemptedToolNames, attempted, name)
  for (const name of pendingPtc.values()) record(attemptedToolNames, attempted, name)
  return { toolNames, attemptedToolNames }
}

/**
 * Map one accounting ending to the terminal stop reason a parent is told.
 *
 * The single rule table shared by {@link epochStopReason} and the cold
 * reconciliation fold, so a restarted process cannot disagree with the account
 * the same log would have produced while live. A recorded failure still wins
 * over a cancellation — stopping a child that had already failed does not turn
 * its failure into a cancellation.
 * @param reason - the accounting turn's recorded ending, or `undefined` when no turn closed over work.
 * @param droppedUnrun - whether accepted work was cancelled out of the inbox without any turn opening over it.
 * @returns its terminal stop reason; `completed` only when the epoch both
 *   closed cleanly and had nothing left to run.
 */
export function stopReasonForEnding(
  reason: TurnEndReason | undefined,
  droppedUnrun: boolean,
): SubagentResult['stopReason'] {
  switch (reason?.kind) {
    case 'max-tokens':
      return 'max-tokens'
    case 'aborted':
    case 'interrupted':
      return 'aborted'
    case 'error':
      return 'error'
    // A pre-step rejection — a hook deny, a policy plugin — discarded input
    // this epoch had claimed: the work was declined, not done.
    case 'blocked':
      return 'refusal'
    // A clean ending and no accounting turn at all share one rule: the epoch
    // finished what it was given unless a cancelled queue says otherwise.
    case undefined:
    case 'completed':
      return droppedUnrun ? 'aborted' : 'completed'
    /* v8 ignore next 4 -- `forked` appears only in constructor seed history, while
     * this function reads an epoch-owned suffix. `TurnEndReason` is merge-extensible,
     * so a backend-added variant cannot be listed; treating an unnameable reason as
     * success would report failed work as completed. */
    default:
      return 'error'
  }
}

/**
 * Why this child's epoch ended, for the terminal lifecycle edge and the
 * manager's own parent delivery. The child's own log is authoritative:
 * teardown succeeding says nothing about whether the model errored, hit its
 * token ceiling, or was cancelled, so deriving the reason from disposal would
 * report failed work as completed.
 *
 * {@link foldConsumedWork} supplies both halves the raw turn sequence cannot:
 * which turn accounts for the work this epoch consumed, and whether accepted
 * work was cancelled after it without any turn opening over it. A recorded
 * failure still wins over a cancellation — stopping a child that had already
 * failed does not turn its failure into a cancellation.
 * @param events - this epoch's own event suffix.
 * @returns its terminal stop reason; `completed` only for an epoch that both
 *   closed cleanly and had nothing left to run.
 */
export function epochStopReason(events: readonly SessionEvent[]): SubagentResult['stopReason'] {
  const { end, droppedUnrun } = foldConsumedWork(events)
  return stopReasonForEnding(end?.data.reason, droppedUnrun)
}

/**
 * Why this child's last consumed turn failed, in the terms the parent can act on.
 *
 * A settlement notice that says only "failed before it finished" is
 * indistinguishable across an upstream queue rejection, an exhausted quota, and
 * a broken transport — and the three call for opposite recoveries: resume the
 * same child, wait, or replace the route. The child's own log already holds the
 * structured `LlmFailure`, so the parent's notice carries it too.
 *
 * Read from the same accounting turn {@link epochStopReason} reads, so a
 * failure that a later clean turn superseded is not reported.
 * @param events - this epoch's own event suffix.
 * @returns the failure detail, or `undefined` when the accounting turn did not fail.
 */
export function epochFailure(events: readonly SessionEvent[]): string | undefined {
  const failure = epochFailureDetail(events)
  return failure === undefined ? undefined : formatFailureDetail(failure)
}

/**
 * Read the structured model-request failure from the accounting turn.
 * @param events - this epoch's own event suffix.
 * @returns the recorded failure, or `undefined` when the accounting turn did not fail.
 */
export function epochFailureDetail(events: readonly SessionEvent[]): LlmFailure | undefined {
  const { end } = foldConsumedWork(events)
  const reason = end?.data.reason
  return reason?.kind === 'error' ? reason.error : undefined
}

/**
 * Render one structured failure as the single line a parent's notice carries.
 *
 * The routing code is included only when it distinguishes something: `UNKNOWN`
 * is the adapter's fallback for an error that carried no code, so printing it
 * would add noise beside the message it already prefixes.
 * @param failure - the recorded structured failure.
 * @returns the message, with its code and HTTP status when either is informative.
 */
export function formatFailureDetail(failure: LlmFailure): string {
  const qualifiers = [
    ...failure.code === 'UNKNOWN' ? [] : [failure.code],
    ...failure.status === undefined ? [] : [`HTTP ${String(failure.status)}`],
  ]
  return qualifiers.length === 0 ? failure.message : `${failure.message} (${qualifiers.join(', ')})`
}

/**
 * Who cancelled this child's last consumed turn.
 *
 * `aborted` alone conflates two situations a parent must handle in opposite
 * ways: a person typed into the child's own session and cancelled the work it
 * was doing (ask before resuming — they may want something else), and the
 * delegating side stopped it (resume). The cancel cause is already recorded on
 * the turn's own ending, so the notice can say which happened.
 * @param events - this epoch's own event suffix.
 * @returns the recorded cancel cause, or `undefined` for any other ending.
 */
export function epochAbortCause(events: readonly SessionEvent[]): TurnEndCancelCause | undefined {
  const { end } = foldConsumedWork(events)
  const reason = end?.data.reason
  return reason?.kind === 'aborted' ? reason.reason : undefined
}

/**
 * Last consumed turn's step, expressed in the terms a delegating model uses to
 * choose a recovery: how the turn ended, whether that step committed anything
 * visible, and how large its largest single reasoning block was. A step that
 * commits neither text nor a tool call has spent its whole ceiling on private
 * reasoning, which a longer prompt or a narrower file scope does not fix.
 * The step is read as the suffix's highest step number rather than by turn
 * number, which holds because a step counter restarts inside each turn: an
 * epoch that opened several turns still ranks every step of its last one
 * above every step of its earlier ones. A future change that lets step
 * numbers span turns would have to narrow this to `end.data.turn` first.
 * @param events - this epoch's own event suffix.
 * @returns the report, or `undefined` when the epoch ran no turn.
 */
export function lastTurnBudget(events: readonly SessionEvent[]): TurnBudgetReport | undefined {
  const { end } = foldConsumedWork(events)
  if (end === undefined) return undefined
  let last: Extract<SessionEvent, { type: 'assistant/message' | 'assistant/attempt' }> | undefined
  for (const event of events) {
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') continue
    if (last === undefined || event.data.step >= last.data.step) last = event
  }
  if (last === undefined) {
    return { turnEnd: end.data.reason.kind, toolCalls: 0, textChars: 0, largestReasoningChars: 0 }
  }
  let textChars = 0
  let toolCalls = 0
  let largestReasoningChars = 0
  for (const record of last.data.stream) {
    if (record.type === 'reasoning-chunks') {
      largestReasoningChars = Math.max(largestReasoningChars, record.texts.join('').length)
    } else if (record.type === 'text-chunks') {
      textChars += record.texts.join('').length
    } else if (record.type === 'tool-call-chunks') {
      toolCalls += 1
    }
  }
  return { turnEnd: end.data.reason.kind, toolCalls, textChars, largestReasoningChars }
}
