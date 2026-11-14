/**
 * Crew commander empty-wait policy. A full timeout ends polling until new input
 * or an Agent status transition starts a new coordination interval.
 * @module @deepseek-ai/dsh-crew/wait-policy
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'

/** Whether a settled wait_agent call consumed its full timeout without input. */
function isEmptyTimeout(result: ToolExecutionResult): boolean {
  if (result.isError) return false
  const value = result.value
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Reflect.get(value, 'timedOut') === true
}

/**
 * Refuse another wait after one empty timeout until input or a status transition arrives.
 * The caller can inspect state once or end its turn; settlement input wakes it normally.
 * @param ctx - commander context owning the guard and its event subscriptions.
 */
export function registerCrewWaitPolicy(ctx: Context): void {
  const emptyTimedOut = new WeakSet<Agent>()
  ctx.on('agent/inbox/inserted', ({ agent }) => { emptyTimedOut.delete(agent) })
  ctx.on('agent/status', ({ agent }) => { emptyTimedOut.delete(agent) })
  ctx.on('tools/result', (exec, result) => {
    const agent = exec.agent
    if (agent === undefined || exec.name !== 'wait_agent' || result.isError) return
    if (isEmptyTimeout(result)) emptyTimedOut.add(agent)
    else emptyTimedOut.delete(agent)
  })
  ctx.tools.guard((exec) => {
    const agent = exec.agent
    if (exec.name !== 'wait_agent' || agent === undefined || !emptyTimedOut.has(agent)) return
    return {
      reason: 'Crew already waited once without receiving input. Do not poll: call list_agents once if role state is uncertain, otherwise report unsettled roles and end the turn. New input will wake you.',
      info: { name: 'CrewWaitError', code: 'CREW_WAIT_REPEATED_TIMEOUT' },
    }
  })
}
