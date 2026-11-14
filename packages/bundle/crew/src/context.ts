/**
 * Crew commander's read-only context-pressure check before continuing an agent.
 * @module @deepseek-ai/dsh-crew/context
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-compaction'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SubagentError } from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-token-meter'
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'

type CrewContextDecision = 'continue' | 'handoff' | 'recover' | 'unavailable'

interface CrewContextResult {
  readonly agent: string
  readonly decision: CrewContextDecision
  readonly provider?: string
  readonly model?: string
  readonly currentTokens?: number
  readonly nextPromptTokens?: number
  readonly projectedTokens?: number
  readonly contextWindow?: number
  readonly compactionThresholdTokens?: number
  readonly handoffThresholdTokens?: number
  readonly reason: string
}

function unavailable(agent: string, reason: string): CrewContextResult {
  return { agent, decision: 'unavailable', reason }
}

/**
 * Register the commander-only pressure query without exposing Session content.
 * @param ctx - commander context carrying tool, Agent, subagent, and token-meter services.
 * @param handoffRatio - fraction of the target's compaction threshold that triggers handoff advice.
 */
export function registerCrewContext(ctx: Context, handoffRatio: number): void {
  ctx.tools.register(defineTool({
    name: 'crew_context',
    description:
      'Read a same-tree agent\'s current context pressure before sending another task. Returns continue, handoff, recover, '
      + 'or unavailable with token counts when available. This advisory snapshot never changes the target session.',
    parameters: {
      agent: {
        type: 'string',
        required: true,
        description: 'Name of another agent in your subagent tree, as shown by list_agents.',
      },
      nextPrompt: {
        type: 'string',
        description: 'Exact continuation text to include in projected pressure. Omit to evaluate only current pressure.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          agent: { type: 'string', required: true },
          decision: { type: 'string', required: true, enum: ['continue', 'handoff', 'recover', 'unavailable'] },
          provider: { type: 'string' },
          model: { type: 'string' },
          currentTokens: { type: 'integer' },
          nextPromptTokens: { type: 'integer' },
          projectedTokens: { type: 'integer' },
          contextWindow: { type: 'integer' },
          compactionThresholdTokens: { type: 'integer' },
          handoffThresholdTokens: { type: 'integer' },
          reason: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec): Promise<CrewContextResult> {
      const caller = exec.agent
      if (caller === undefined) throw new ToolContextUnavailableError('crew_context requires a calling agent')
      const agents = ctx.get('agents')
      const subagents = ctx.get('subagents')
      const tokenMeter = ctx.get('tokenMeter')
      if (agents === undefined || subagents === undefined || tokenMeter === undefined) {
        throw new ToolContextUnavailableError('crew_context requires agents, subagents, and tokenMeter services')
      }
      const targetId = await subagents.resolveName(caller, args.agent, exec.signal)
      const target = agents.get(targetId)
      if (target === undefined) {
        return unavailable(args.agent, 'Target agent is not live. Recover from existing reports and artifacts before choosing a continuation.')
      }
      if (subagents.rootOf(target).id !== subagents.rootOf(caller).id) {
        throw new SubagentError(`crew_context cannot inspect agent ${JSON.stringify(args.agent)} outside the caller's subagent tree`, 'UNAUTHORIZED')
      }
      const compaction = target.ctx.get('compaction')
      if (compaction === undefined) return unavailable(args.agent, 'Target agent has no compaction pressure reader.')
      const pressure = await compaction.measurePressure(target, exec.signal)
      if (pressure.status === 'unavailable') {
        const reason = {
          unsupported: 'Target agent\'s compaction engine does not support pressure measurement.',
          'route-unavailable': 'Target agent has no resolvable provider/model route.',
          'context-window-unavailable': 'The target model declares no context window.',
        }[pressure.reason]
        return {
          ...unavailable(args.agent, reason),
          ...pressure.provider === undefined ? {} : { provider: pressure.provider },
          ...pressure.model === undefined ? {} : { model: pressure.model },
        }
      }
      const handoffThresholdTokens = Math.floor(pressure.compactionThresholdTokens * handoffRatio)
      const nextPromptTokens = args.nextPrompt === undefined ? undefined : tokenMeter.estimateMessage(createUserMessage({
        content: [
          { type: 'text', text: `Agent ${subagents.namesOf(caller).self} sent a message: ` },
          { type: 'text', text: args.nextPrompt },
        ],
        source: { kind: 'user' },
      }))
      const projectedTokens = pressure.currentTokens + (nextPromptTokens ?? 0)
      const decision = pressure.currentTokens >= pressure.compactionThresholdTokens ? 'recover'
        : projectedTokens >= handoffThresholdTokens ? 'handoff'
          : 'continue'
      const reason = {
        continue: 'Current and projected context are below the handoff threshold.',
        handoff: 'Current or projected context reached the handoff threshold. Request a concise handoff, then start a replacement for the same objective.',
        recover: 'Current context reached the compaction threshold. Do not message this worker; recover from existing reports and artifacts.',
      }[decision]
      return {
        agent: args.agent,
        decision,
        provider: pressure.provider,
        model: pressure.model,
        currentTokens: pressure.currentTokens,
        ...nextPromptTokens === undefined ? {} : { nextPromptTokens },
        projectedTokens,
        contextWindow: pressure.contextWindow,
        compactionThresholdTokens: pressure.compactionThresholdTokens,
        handoffThresholdTokens,
        reason,
      }
    },
  }))
}
