/**
 * Model-visible messages owned by continuable-subagent orchestration.
 *
 * @module @deepseek-ai/dsh-subagent/continuation-messages
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, LlmFailure } from '@deepseek-ai/dsh-llm'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ActivationTerminal } from './lifecycle.ts'
import type { SubagentResult, TurnBudgetReport } from './types.ts'

/** Durable attribution for one model-authored message between Agents. */
export interface AgentMessageSource {
  readonly kind: 'agent-message'
  /** A message another agent addressed to this one (`relay` context form). */
  readonly form: 'relay'
  /** Session id of the Agent whose tool call produced the message. */
  readonly senderSessionId: SessionId
}

/** Model route used by the child's latest committed request, when one exists. */
export interface SubagentSettlementModelRoute {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string | undefined
}

/** Child composition facts that let recovery policies attribute a settlement. */
export interface SubagentSettlementAttribution {
  readonly agentPreset?: string | undefined
  readonly modelRoute?: SubagentSettlementModelRoute | undefined
}

/**
 * Durable attribution for the runtime's own account of a continuable child
 * settling. Deliberately a different kind from
 * {@link AgentMessageSource}: an Agent message is content the sender chose,
 * while this message is the manager stating what became of the child, and a
 * transcript that merged them would credit the child with words it never wrote.
 */
export interface SubagentSettledMessageSource {
  readonly kind: 'subagent-settled'
  /** A runtime account shown without expanding the row (`notice` context form). */
  readonly form: 'notice'
  /** One-line account of how the child ended. */
  readonly summary: string
  /** Exact execution stop reason; absent on historical notices. Writers always include it. */
  readonly stopReason?: SubagentResult['stopReason']
  /** Session id of the child that settled. */
  readonly senderSessionId: SessionId
  /** Preset recorded on the child's Session; absent on historical or external notices. */
  readonly agentPreset?: string | undefined
  /** Model route of the child's latest committed request; absent when no request committed. */
  readonly modelRoute?: SubagentSettlementModelRoute | undefined
  /** Structured model-request failure; absent on historical notices and non-model failures. */
  readonly failure?: LlmFailure | undefined
  /** Structured child result; absent on historical notices and unstructured runs. */
  readonly structured?: JsonValue | undefined
  /** Tool names with a non-error result in the epoch, unique in first-result order. */
  readonly toolNames?: string[] | undefined
  /** Tool names whose bodies may have run, excluding explicit pre-dispatch failures. */
  readonly attemptedToolNames?: readonly string[] | undefined
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'agent-message': AgentMessageSource
    'subagent-settled': SubagentSettledMessageSource
  }
}

/** Build durable attribution for one Agent message. */
function agentMessageSource(sender: Agent): AgentMessageSource {
  return {
    kind: 'agent-message',
    form: 'relay',
    senderSessionId: sender.id,
  }
}

/**
 * Build the model-visible and durable representation of one Agent message.
 * @param sender - exact live Agent that authored the message.
 * @param senderName - the sender's model-facing name in its subagent tree.
 * @param content - model-visible message blocks supplied by the sender.
 * @returns the durable user-message representation delivered to the recipient.
 */
export function createAgentMessage(
  sender: Agent,
  senderName: string,
  content: ContentBlock[],
): ReturnType<typeof createUserMessage> {
  return createUserMessage({
    content: [
      { type: 'text' as const, text: `Agent ${senderName} sent a message: ` },
      ...content,
    ],
    source: agentMessageSource(sender),
  })
}

/**
 * Append automatic result-delivery guidance to a parent-delivered child's initial task.
 * @param prompt - initial model-visible task blocks.
 * @returns task blocks followed by the result-delivery guidance.
 */
export function withResultDeliveryGuidance(
  prompt: ContentBlock[],
): ContentBlock[] {
  return [
    ...prompt,
    {
      type: 'text',
      text: 'Your final answer is delivered automatically if your '
        + 'parent is still online. Include the result and relevant evidence in that answer; the parent does not '
        + 'receive your full transcript, tool output, or reasoning. If your last action is a message to your '
        + 'parent, the completion notice omits your final answer; include the result and relevant evidence in that message.',
    },
  ]
}

/**
 * One line telling a parent that a background child is finished and why, in
 * the parent's own task vocabulary.
 * @param childName - the model-facing name the parent knows the child by.
 * @param terminal - the recorded terminal state; `abortCause` refines `aborted`.
 * @param continuable - whether the child accepts a later message.
 * @returns the model-facing opening line of the settlement notice.
 */
function settlementSummary(childName: string, terminal: ActivationTerminal, continuable: boolean): string {
  const subject = `Background subagent ${childName}`
  switch (terminal.stopReason) {
    case 'completed':
      return continuable
        ? `${subject} finished and will do no further work unless you send it more.`
        : `${subject} finished. It cannot receive follow-up messages.`
    // Who stopped it decides what the parent should do next: a person typing in
    // the child's own session usually wants something else, while the
    // delegating side stopping it means the work is still owed.
    case 'aborted':
      switch (terminal.abortCause?.kind) {
        case 'user':
          return `${subject} was stopped before it finished, by a person writing in its own session.`
        case 'disposed':
          return `${subject} was stopped before it finished, when its runtime was disposed.`
        case 'hook':
          return `${subject} was stopped before it finished, by a hook.`
        default:
          return `${subject} was stopped before it finished.`
      }
    // Name the limit. A parent that reads a vague "ran out of room" as context
    // exhaustion discards a child that still had context left.
    case 'max-tokens':
      return `${subject} hit its output token limit before it finished.`
    // A pre-step rejection — a hook deny, a policy plugin — discarded input
    // the child had claimed, so the parent must not treat the task as done.
    case 'refusal':
      return `${subject} declined the task.`
    case 'error':
      return `${subject} failed before it finished.`
    /* v8 ignore next 4 -- `SubagentResult['stopReason']` is merge-extensible, so this arm
     * needs a backend that adds a variant; an unnameable ending is reported as unfinished
     * rather than silently as success. */
    default:
      return `${subject} ended abnormally (${String(terminal.stopReason)}) before it finished.`
  }
}

/**
 * One line naming how the child spent its final turn's output budget, appended
 * when that turn produced nothing visible. A parent that reads only "ran out of
 * room" cannot tell a child that burned its ceiling on one reasoning block from
 * one whose context filled up, and re-delegates with the wrong constraint.
 * @param budget - the child's last consumed turn, as captured at settlement.
 * @returns the diagnosis line, or `undefined` when the turn emitted something.
 */
function budgetDiagnosis(budget: TurnBudgetReport): string | undefined {
  // Only the ceiling is a budget death. A parent-stopped or policy-rejected
  // child also ends with no visible output, and naming output budget for it
  // would send the next re-delegation after a constraint that never bit.
  if (budget.turnEnd !== 'max-tokens') return undefined
  if (budget.textChars > 0 || budget.toolCalls > 0) return undefined
  const block = budget.largestReasoningChars > 0
    ? `${budget.largestReasoningChars.toLocaleString('en-US')} characters of reasoning in one block and no visible output`
    : 'no visible output'
  return `It ended turn max-tokens with ${block}; the constraint that stopped it was output budget, not the size of the task.`
}

/**
 * Build the runtime-owned settlement notice from the child's nonempty closing text.
 * @param childId - durable child session id recorded as the sender.
 * @param childName - model-facing child name used in the notice text.
 * @param terminal - recorded terminal state for the settled Activation.
 * @param continuable - whether the child can accept another task.
 * @param omitClosingText - replace the closing text when the child's last action
 *   was a message to its direct parent.
 * @param attribution - child preset and latest committed model route for recovery policy reads.
 * @returns the durable user-message representation delivered to the parent.
 */
export function createSettlementMessage(
  childId: SessionId,
  childName: string,
  terminal: SubagentResult,
  continuable = true,
  omitClosingText = false,
  attribution: SubagentSettlementAttribution = {},
): ReturnType<typeof createUserMessage> {
  const summary = settlementSummary(childName, terminal, continuable)
  // Parent providers receive this notice as a user message and may reject
  // nontext assistant blocks. Keep this conversion local so SDK/UI consumers
  // retain the complete child output.
  const closingText = terminal.output.flatMap(block =>
    block.type === 'text' && block.text.length > 0 ? [block] : [],
  )
  const diagnosis = terminal.budget === undefined ? undefined : budgetDiagnosis(terminal.budget)
  return createUserMessage({
    content: [
      { type: 'text' as const, text: summary },
      ...omitClosingText
        ? [{ type: 'text' as const, text: 'It sent you a message just before finishing, so its closing message is omitted.' }]
        : closingText.length === 0
          ? [{ type: 'text' as const, text: 'It left no closing message.' }]
          : [{ type: 'text' as const, text: 'Its closing message:' }, ...closingText],
      ...diagnosis === undefined ? [] : [{ type: 'text' as const, text: diagnosis }],
      ...terminal.structured !== undefined
        ? [{ type: 'text' as const, text: `Structured result: ${JSON.stringify(terminal.structured)}` }] : [],
      ...terminal.diagnostic !== undefined
        ? [{ type: 'text' as const, text: terminal.diagnostic }] : [],
    ],
    source: {
      kind: 'subagent-settled' as const,
      form: 'notice' as const,
      summary: boundContextSummary(summary),
      stopReason: terminal.stopReason,
      senderSessionId: childId,
      ...attribution.agentPreset === undefined ? {} : { agentPreset: attribution.agentPreset },
      ...attribution.modelRoute === undefined ? {} : { modelRoute: attribution.modelRoute },
      ...terminal.failure === undefined ? {} : { failure: terminal.failure },
      ...terminal.structured === undefined ? {} : { structured: terminal.structured as JsonValue },
      ...terminal.toolNames === undefined ? {} : { toolNames: terminal.toolNames },
      ...terminal.attemptedToolNames === undefined ? {} : { attemptedToolNames: terminal.attemptedToolNames },
    },
  })
}
