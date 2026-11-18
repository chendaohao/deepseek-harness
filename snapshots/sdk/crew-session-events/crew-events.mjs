/**
 * Append Crew recovery events and one fully attributed settlement for SDK and persistence projections.
 * This fixture does not exercise Crew route selection, replacement, confirmation, or budget enforcement.
 */
export const name = 'snapshot-crew-session-events'

/** @param {import('@deepseek-ai/cordis').Context} ctx - Scenario-owned runtime. */
export function apply(ctx) {
  ctx.on('agent/pre-step', ({ agent, turn, step }, next) => {
    if (agent.session.header.parentSession !== undefined || turn !== 1 || step !== 1) return next()
    agent.session.append('crew/routes-selected', {
      presetId: 'snapshot-routes',
      presetName: 'Snapshot routes',
      routes: {
        worker: { provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'high' },
        planner: { provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'max' },
        reviewer: { provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'max' },
      },
    })
    agent.session.append('crew/route-replaced', {
      role: 'worker',
      route: { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'high' },
    })
    agent.session.append('crew/route-failed', {
      role: 'worker',
      route: { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'high' },
      code: 'QUOTA',
    })
    agent.session.append('crew/route-confirmed', { role: 'worker' })
    agent.session.append('crew/run-budget-exceeded', {
      turn,
      reason: 'steps',
      limit: 300,
      observed: 300,
    })
    return next()
  })

  // Publish after the request opens, inside the SDK result's collection window.
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (agent.session.header.parentSession !== undefined || frame.type !== 'start'
      || frame.turn !== 1 || frame.step !== 1) return
    agent.session.append('user/message', {
      content: [{ type: 'text', text: 'Background subagent snapshot-worker failed before it finished.' }],
      source: {
        kind: 'subagent-settled',
        form: 'notice',
        summary: 'Background subagent snapshot-worker failed before it finished.',
        stopReason: 'error',
        senderSessionId: 'snapshot-settled-child',
        agentPreset: 'crew-worker',
        modelRoute: { provider: 'workbuddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' },
        failure: { message: 'upstream quota exhausted', code: 'QUOTA' },
        structured: { outcome: 'failed', reportPath: 'reports/snapshot-worker.md' },
        toolNames: ['read', 'grep'],
        attemptedToolNames: ['read', 'grep', 'bash'],
      },
      role: 'user',
      id: 'snapshot-subagent-settled',
    }, { surfaceOp: 'append' })
  })
}
