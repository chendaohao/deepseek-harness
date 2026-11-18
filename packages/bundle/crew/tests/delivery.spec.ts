import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { brandString } from '@deepseek-ai/dsh-brand'
import GoalService from '@deepseek-ai/dsh-goal'
import type { GoalId } from '@deepseek-ai/dsh-goal/types'
import { agentPresetProjectionDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { createUserMessage, MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionLogOffset, SessionSeq, TOOL_OUTCOME_UNKNOWN } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { defineContentToolFixture, executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import type { SubagentStopReason } from '@deepseek-ai/dsh-subagent'
import { CREW_DELIVERY_ERROR_INFO, crewDeliveryProjectionDefinition, startCrewDelivery } from '../src/delivery.ts'

function goalChange(session: Session, revision = 1, id = 'delivery-goal'): void {
  session.append('goal/change', {
    kind: 'goal/change',
    version: 1,
    operation: revision === 1 ? 'create' : 'edit',
    goal: {
      id: brandString<GoalId>(id),
      revision,
      objective: 'deliver verified work',
      phase: 'active',
      maxGoalRounds: 5,
    },
    roundsStarted: 0,
    createdAt: 1,
    updatedAt: revision,
  })
}

function clearGoal(session: Session, id = 'delivery-goal', currentRevision = 1): void {
  session.append('goal/change', {
    kind: 'goal/change',
    version: 1,
    operation: 'clear',
    cleared: { id: brandString<GoalId>(id), revision: currentRevision + 1 },
    clearedAt: currentRevision + 1,
  })
}

function settlement(
  session: Session,
  agentPreset: 'crew-worker' | 'crew-reviewer',
  verdict?: 'PASS' | 'FAIL',
  options: {
    goalId?: string
    goalRevision?: number
    toolNames?: string[]
    attemptedToolNames?: string[]
    senderSessionId?: string
    structured?: unknown
    stopReason?: SubagentStopReason
  } = {},
): void {
  const toolNames = options.toolNames ?? (agentPreset === 'crew-worker' ? ['bash'] : undefined)
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'settlement' }],
    source: {
      kind: 'subagent-settled',
      form: 'notice',
      summary: 'settled',
      stopReason: options.stopReason ?? 'completed',
      senderSessionId: SessionId(options.senderSessionId ?? `${agentPreset}-${session.seq}`),
      agentPreset,
      ...toolNames === undefined ? {} : { toolNames },
      ...options.attemptedToolNames === undefined ? {} : { attemptedToolNames: options.attemptedToolNames },
      ...verdict === undefined ? {} : {
        structured: {
          verdict,
          reportPath: '.dsh/reports/delivery-review.md',
          goalId: options.goalId ?? 'delivery-goal',
          goalRevision: options.goalRevision ?? 1,
        },
      },
    },
  }), { surfaceOp: 'append' })
}

/**
 * Create a live role child of `parent`, the state a running delegation has,
 * and return its detach disposer: settlement removes the child Session, so
 * detaching reproduces "it is no longer running here".
 */
function liveChild(ctx: Context, parent: Session, childId: string, preset = 'crew-worker'): () => void {
  const id = SessionId(childId)
  const session = ctx.sessions.prepare(id, {
    meta: { parentSession: parent.id, agentPreset: preset, origin: 'subagent', delegationDepth: 1 },
  })
  const detach = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  return detach
}

function gitCall(session: Session, args: readonly string[], callId = 'crew-git-write', operation = 'commit'): void {
  session.append('tool/call', {
    turn: 1,
    step: 1,
    callId: ToolCallId(callId),
    name: 'crew_git',
    arguments: JSON.stringify({ operation, args }),
  })
}

function implementationCall(session: Session, name: string, callId = 'implementation-write', args = '{}'): void {
  session.append('tool/call', {
    turn: 1,
    step: 1,
    callId: ToolCallId(callId),
    name,
    arguments: args,
  })
}

function toolResult(
  session: Session,
  options: { callId?: string; isError?: boolean; code?: string; errorName?: string; text?: string } = {},
): void {
  const callId = ToolCallId(options.callId ?? 'crew-git-write')
  const callSeq = session.snapshotEvents().findLast(event =>
    event.type === 'tool/call' && event.data.callId === callId)?.seq
  session.append('tool/result', {
    turn: 1,
    step: 1,
    message: {
      role: 'tool',
      id: MessageId(`tool-result-${callId}`),
      source: { kind: 'tool', callId },
      toolCallId: callId,
      content: [{ type: 'text', text: options.text ?? (options.isError === true ? 'rejected' : 'written') }],
      isError: options.isError === true,
    },
    ...options.code === undefined ? {} : { error: { name: options.errorName ?? 'ToolOutcomeUnknownError', code: options.code } },
  }, {
    surfaceOp: 'append',
    ...callSeq === undefined ? {} : { sourceEventSeqs: [callSeq] },
  })
}

interface Harness {
  readonly ctx: Context
  readonly parent: Agent
}

let harnessSequence = 0
async function harness(preset = 'crew'): Promise<Harness> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.sessionProjections.register(agentPresetProjectionDefinition)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(GoalService)
  const { agent: parent } = await ctx.agents.create({
    sessionId: SessionId(`delivery-parent-${preset}-${++harnessSequence}`),
    agentOptions: { provider: 'mock', model: 'mock' },
    meta: { agentPreset: preset },
  })
  await startCrewDelivery(ctx)
  ctx.effect(() => ctx.tools.register(defineContentToolFixture({
    name: 'update_goal',
    description: 'Complete a goal in the delivery fixture.',
    parameters: { goal_id: { type: 'string', required: true } },
    execute: (_args, exec) => {
      // The agent is always present for a model-issued call; the fixture keeps
      // the real service path rather than fabricating one.
      if (exec.agent === undefined) throw new Error('the delivery fixture requires a calling agent')
      const agent = exec.agent
      const goal = ctx.goals.get(agent)
      return Promise.resolve([{
        type: 'text',
        text: goal === undefined
          ? 'no goal'
          : ctx.goals.complete(agent, { id: goal.id, revision: goal.revision }).phase,
      }])
    },
  })), 'crew delivery fixture: update_goal')
  return { ctx, parent }
}

let callSequence = 0
function complete(test: Harness, agent = test.parent) {
  return executeModelToolFixture(test.ctx, {
    signal: new AbortController().signal,
    callId: ToolCallId(`delivery-call-${++callSequence}`),
    name: 'update_goal',
    arguments: { action: 'complete', goal_id: 'delivery-goal', revision: 1 },
    agent,
  })
}

describe('Crew delivery acceptance', () => {
  it('requires a reviewer PASS after the latest worker settlement', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    settlement(test.parent.session, 'crew-worker')
    await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })

    settlement(test.parent.session, 'crew-reviewer', 'PASS')
    await expect(complete(test)).resolves.toMatchObject({ isError: false })
  })

  it('invalidates a PASS when another worker settles afterwards', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    settlement(test.parent.session, 'crew-worker')
    settlement(test.parent.session, 'crew-reviewer', 'PASS')
    settlement(test.parent.session, 'crew-worker')

    await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })
  })

  it('invalidates an old PASS when a worker bash call failed after a possible write', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    settlement(test.parent.session, 'crew-reviewer', 'PASS')
    // lifecycle.toolNames contains only non-error results; attemptedToolNames
    // retains the failed call that may already have written before exiting 1.
    settlement(test.parent.session, 'crew-worker', undefined, {
      toolNames: [],
      attemptedToolNames: ['bash'],
    })

    await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })
  })

  it('invalidates a PASS when the goal revision changes', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    settlement(test.parent.session, 'crew-worker')
    settlement(test.parent.session, 'crew-reviewer', 'PASS')
    goalChange(test.parent.session, 2)

    await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })
  })

  it('rejects FAIL and a missing structured verdict', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    settlement(test.parent.session, 'crew-worker')
    settlement(test.parent.session, 'crew-reviewer', 'FAIL')
    await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })

    settlement(test.parent.session, 'crew-reviewer')
    await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })
  })

  it('allows a goal with no implementation work', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    await expect(complete(test)).resolves.toMatchObject({ isError: false })
  })

  it('requires a fresh PASS after a non-zero Git exit returned as a successful result', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    settlement(test.parent.session, 'crew-reviewer', 'PASS')
    gitCall(test.parent.session, ['--message=checkpoint'])
    toolResult(test.parent.session, { text: 'exitCode: 1' })

    await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })
  })

  it('does not require review for a read-only worker or pre-dispatch Git validation', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    settlement(test.parent.session, 'crew-reviewer', 'PASS')
    settlement(test.parent.session, 'crew-worker', undefined, { toolNames: ['read', 'grep'] })
    gitCall(test.parent.session, ['--message=checkpoint'])
    toolResult(test.parent.session, { isError: true, code: 'CREW_GIT_ARGUMENTS', errorName: 'CrewGitError' })

    await expect(complete(test)).resolves.toMatchObject({ isError: false })
  })

  it.each(['ABORTED', 'CREW_GIT_FAILED'])(
    'invalidates an old PASS when a completed Git write reports %s',
    async (code) => {
      const test = await harness()
      goalChange(test.parent.session)
      settlement(test.parent.session, 'crew-reviewer', 'PASS')
      gitCall(test.parent.session, ['--message=checkpoint'])
      toolResult(test.parent.session, { isError: true, code })

      await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })
    },
  )

  it('keeps a failed Commander bash write pending and invalidates its old PASS', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    settlement(test.parent.session, 'crew-reviewer', 'PASS')
    implementationCall(test.parent.session, 'bash', 'failed-bash-write')

    await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })
    toolResult(test.parent.session, { callId: 'failed-bash-write', isError: true, code: 'ABORTED' })
    await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })
    settlement(test.parent.session, 'crew-reviewer', 'PASS')
    await expect(complete(test)).resolves.toMatchObject({ isError: false })
  })

  it('does not inherit implementation work when a new goal follows a clear', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    settlement(test.parent.session, 'crew-worker')
    clearGoal(test.parent.session)
    goalChange(test.parent.session, 1, 'new-goal')

    await expect(complete(test)).resolves.toMatchObject({ isError: false })
  })

  it('rejects a reviewer PASS that names a different goal revision', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    settlement(test.parent.session, 'crew-worker')
    settlement(test.parent.session, 'crew-reviewer', 'PASS', { goalRevision: 2 })

    await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })
  })

  it('treats a successful shell command as work requiring delivery review', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    settlement(test.parent.session, 'crew-worker', undefined, { toolNames: ['bash'] })
    await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })
  })

  it('blocks completion while a role child is still running', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    // The child has changed files but has not settled, so no notice describes
    // that work yet; only its liveness proves it is in flight.
    liveChild(test.ctx, test.parent.session, 'running-worker')

    await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })
  })

  it('admits completion once the running child settles with no implementation work', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    const detachChild = liveChild(test.ctx, test.parent.session, 'quiet-worker')
    // Settlement removes the child Session and delivers the notice.
    detachChild()
    settlement(test.parent.session, 'crew-worker', undefined, {
      senderSessionId: 'quiet-worker',
      toolNames: ['read', 'grep'],
    })

    await expect(complete(test)).resolves.toMatchObject({ isError: false })
  })

  it('requires a review when the settling child did implement work', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    const detachChild = liveChild(test.ctx, test.parent.session, 'busy-worker')
    detachChild()
    settlement(test.parent.session, 'crew-worker', undefined, { senderSessionId: 'busy-worker' })

    await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })
  })

  it('does not block on a child Session that belongs to another commander', async () => {
    const test = await harness()
    const other = await harness()
    goalChange(test.parent.session)
    liveChild(test.ctx, other.parent.session, 'foreign-worker')

    await expect(complete(test)).resolves.toMatchObject({ isError: false })
  })

  it('does not treat a live non-role child as implementation work in progress', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    liveChild(test.ctx, test.parent.session, 'helper', 'default')

    await expect(complete(test)).resolves.toMatchObject({ isError: false })
  })

  it('treats an unknown Git outcome as possible implementation work', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    settlement(test.parent.session, 'crew-reviewer', 'PASS')
    gitCall(test.parent.session, ['--message=checkpoint'])
    toolResult(test.parent.session, { isError: true, code: TOOL_OUTCOME_UNKNOWN })

    await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })
  })

  it.each(['not-json', 'null', '{}'])(
    'keeps an ambiguous crew_git call (%s) as a possible write',
    async (args) => {
      const test = await harness()
      goalChange(test.parent.session)
      settlement(test.parent.session, 'crew-reviewer', 'PASS')
      implementationCall(test.parent.session, 'crew_git', 'ambiguous-git-write', args)
      toolResult(test.parent.session, { callId: 'ambiguous-git-write', isError: true, code: TOOL_OUTCOME_UNKNOWN })

      await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })
    },
  )

  it('keeps an outstanding Git write across a goal create or clear', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    settlement(test.parent.session, 'crew-worker')
    settlement(test.parent.session, 'crew-reviewer', 'PASS')
    gitCall(test.parent.session, ['--message=checkpoint'])
    // The goal is replaced while the write has no recorded outcome.
    clearGoal(test.parent.session)
    goalChange(test.parent.session, 1, 'delivery-goal-2')

    await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })
  })

  it('counts a Git write whose result arrives after the goal was replaced', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    gitCall(test.parent.session, ['--message=checkpoint'])
    clearGoal(test.parent.session)
    goalChange(test.parent.session, 1, 'delivery-goal-2')
    toolResult(test.parent.session)

    await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })
  })

  it('releases a write from a result that cites no source event', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    settlement(test.parent.session, 'crew-reviewer', 'PASS')
    gitCall(test.parent.session, ['--message=checkpoint'])
    // Recovery synthesizes the result of a call that never started; it carries
    // no cited call seq, so only the stored coordinates can close the write.
    test.parent.session.append('tool/result', {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        id: MessageId('recovered-result'),
        source: { kind: 'tool', callId: ToolCallId('crew-git-write') },
        toolCallId: ToolCallId('crew-git-write'),
        content: [{ type: 'text', text: 'not started' }],
        isError: true,
      },
      error: { name: 'ToolNotStartedError', code: 'TOOL_NOT_STARTED' },
    }, { surfaceOp: 'append' })

    await expect(complete(test)).resolves.toMatchObject({ isError: false })
  })

  it('does not invalidate a PASS for pre-dispatch argument validation', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    settlement(test.parent.session, 'crew-reviewer', 'PASS')
    implementationCall(test.parent.session, 'write', 'invalid-write')
    toolResult(test.parent.session, {
      callId: 'invalid-write',
      isError: true,
      code: 'INVALID_ARGS',
      errorName: 'ToolArgsError',
    })

    await expect(complete(test)).resolves.toMatchObject({ isError: false })
  })

  it('treats `crew_git branch --list` as a read', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    gitCall(test.parent.session, ['--list', 'topic/*'], 'branch-query', 'branch')
    toolResult(test.parent.session, { callId: 'branch-query' })

    await expect(complete(test)).resolves.toMatchObject({ isError: false })
  })

  it('treats branch creation as a write', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    gitCall(test.parent.session, ['topic/next'], 'branch-create', 'branch')
    toolResult(test.parent.session, { callId: 'branch-create' })

    await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })
  })

  it('keeps each outstanding write when the model reuses one callId', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    // The model chooses callId, so two steps may share it; each write keeps its
    // own outstanding intent until its own call's result arrives.
    const write = (turn: number) => test.parent.session.append('tool/call', {
      turn,
      step: 1,
      callId: ToolCallId('reused-call'),
      name: 'crew_git',
      arguments: JSON.stringify({ operation: 'commit', args: [`--message=${turn}`] }),
    }).seq
    const answer = (turn: number, callSeq: SessionSeq): void => {
      test.parent.session.append('tool/result', {
        turn,
        step: 1,
        message: {
          role: 'tool',
          id: MessageId(`reused-call-result-${turn}`),
          source: { kind: 'tool', callId: ToolCallId('reused-call') },
          toolCallId: ToolCallId('reused-call'),
          content: [{ type: 'text', text: 'written' }],
          isError: false,
        },
      }, { surfaceOp: 'append', sourceEventSeqs: [callSeq] })
    }
    const firstCall = write(1)
    const secondCall = write(2)
    answer(1, firstCall)
    // A PASS newer than the one recorded write, so only the second call's
    // missing outcome can refuse completion here.
    settlement(test.parent.session, 'crew-reviewer', 'PASS')
    await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })

    answer(2, secondCall)
    // The second write succeeded, so it is itself newer implementation work.
    settlement(test.parent.session, 'crew-reviewer', 'PASS')
    await expect(complete(test)).resolves.toMatchObject({ isError: false })
  })

  it('refuses a completion that races a settlement arriving after the tool gate', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    settlement(test.parent.session, 'crew-worker')
    settlement(test.parent.session, 'crew-reviewer', 'PASS')
    // The check the tool path performed passed; a worker settles before the
    // append, so only the commit point can still refuse.
    // Registered through an effect so the listener leaves with its own fiber
    // instead of outliving this case on the shared context.
    test.ctx.effect(() => test.ctx.on('tools/pre-execute', async (_exec, next) => {
      settlement(test.parent.session, 'crew-worker')
      return next()
    }), 'crew delivery fixture: late settlement')

    await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })
  })

  it('refuses completion for a Remote caller that bypasses the tool gate', async () => {
    const test = await harness()
    goalChange(test.parent.session)
    settlement(test.parent.session, 'crew-worker')
    const goal = test.ctx.goals.get(test.parent)
    if (goal === undefined) throw new Error('expected a current goal')

    expect(() => test.ctx.goals.complete(test.parent, { id: goal.id, revision: goal.revision }))
      .toThrow(expect.objectContaining(CREW_DELIVERY_ERROR_INFO))
    settlement(test.parent.session, 'crew-reviewer', 'PASS')
    expect(test.ctx.goals.complete(test.parent, { id: goal.id, revision: goal.revision }).phase).toBe('complete')
  })

  it('gates tool and Remote completion after a blank standard Session selects crew', async () => {
    const test = await harness('standard')
    goalChange(test.parent.session)
    test.parent.session.append('agent-preset/selected', { agentPreset: 'crew' })
    settlement(test.parent.session, 'crew-worker')
    const goal = test.ctx.goals.get(test.parent)
    if (goal === undefined) throw new Error('expected a current goal')

    await expect(complete(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_DELIVERY_ERROR_INFO } })
    expect(() => test.ctx.goals.complete(test.parent, { id: goal.id, revision: goal.revision }))
      .toThrow(expect.objectContaining(CREW_DELIVERY_ERROR_INFO))
    settlement(test.parent.session, 'crew-reviewer', 'PASS')
    expect(test.ctx.goals.complete(test.parent, { id: goal.id, revision: goal.revision }).phase).toBe('complete')
  })

  it('leaves non-crew sessions outside the delivery policy', async () => {
    const test = await harness('default')
    goalChange(test.parent.session)
    settlement(test.parent.session, 'crew-worker')

    await expect(complete(test)).resolves.toMatchObject({ isError: false })
  })

  it('refuses a v1 checkpoint whose pending writes carry no coordinates', () => {
    // v1 stored `true` for each outstanding write; v2 stores its coordinates so
    // an uncited result can still close it. A v1 checkpoint must not be read as
    // v2 state, or a restored commander would hold writes it cannot resolve.
    expect(crewDeliveryProjectionDefinition.stateVersion).toBe(2)
    expect(crewDeliveryProjectionDefinition.stateSchema.safeParse({
      current: null,
      pendingGitWrites: { 'call:1': true },
    }).success).toBe(false)
    expect(crewDeliveryProjectionDefinition.stateSchema.safeParse({
      current: null,
      pendingGitWrites: {},
    }).success).toBe(true)
  })

  it('restores a delivery checkpoint with suffix replay', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const { SessionProjectionRegistry } = await import('@deepseek-ai/dsh-session-projection')
    await ctx.plugin(SessionProjectionRegistry)
    const handle = await ctx.sessionProjections.register(crewDeliveryProjectionDefinition)
    const session = Session.create(SessionId('delivery-checkpoint'))
    goalChange(session)
    settlement(session, 'crew-worker')
    // The checkpoint cuts mid-write: an outstanding write is the state a
    // restored fold must reproduce before its suffix replay closes it.
    gitCall(session, ['--message=checkpoint'])
    settlement(session, 'crew-reviewer', 'PASS')
    const checkpoint = ctx.sessionProjections.checkpoint(session)
    toolResult(session)
    settlement(session, 'crew-worker')

    const floor = ctx.sessionProjections.restoreFloor(checkpoint) ?? SessionLogOffset(0)
    const restored = ctx.sessionProjections.restore(
      checkpoint,
      session.snapshotEvents().slice(floor),
      floor,
      session.header,
      SessionLogOffset(0),
    )
    expect(restored.checkpoint.crewDelivery?.val).toEqual(handle.stateOf(session))
  })
})
