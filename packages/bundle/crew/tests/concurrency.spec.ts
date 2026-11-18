import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { agentCarrier, type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import SubagentRuntime, { SubagentRunId } from '@deepseek-ai/dsh-subagent'
import type { SubagentDescendantListEntry, SubagentRunInfo } from '@deepseek-ai/dsh-subagent'
import { defineContentToolFixture, executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import type { ToolExecutionToken, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { agentPresetProjectionDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { CREW_CONCURRENCY_ERROR_INFO, startCrewConcurrency } from '../src/concurrency.ts'

interface Harness {
  readonly ctx: Context
  readonly parent: Agent
  /** Sessions the tree read reports as running role children. */
  readonly active: Session[]
  /** Replace the tree read each admission awaits; the default reports {@link active}. */
  readDescendants(read: () => Promise<SubagentDescendantListEntry[]>): void
}

interface HarnessOptions {
  readonly limit?: number
  readonly agentPreset?: string
  /** Mount the real subagent service instead of a tree-read stub. */
  readonly runtime?: boolean
  /** Run inside the `worker` tool body, before its result settles. */
  readonly onWorker?: (harness: Harness, exec: ToolRunContext) => Promise<void>
}

async function harness(options: HarnessOptions = {}): Promise<Harness> {
  const { limit = 1, agentPreset = 'crew', runtime = false, onWorker } = options
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, runtime ? { workingDirectory: true } : {})
  await ctx.plugin(AgentLoop, { agents: [] })
  const { agent: parent } = await ctx.agents.create({
    sessionId: SessionId(`concurrency-${agentPreset}`),
    agentOptions: { provider: 'mock', model: 'mock' },
    meta: { agentPreset },
  })
  const active: Session[] = []
  // `listDescendants` reports publication identity without the catalog-only
  // `createdAt` timestamp, so the fixture matches that row exactly.
  const entry = (session: Session): SubagentDescendantListEntry => ({
    kind: 'child', id: session.id,
    mode: 'continuable', label: 'active role', name: session.id,
    parentId: parent.id, depth: 1, path: session.id, activity: 'running', hasChildren: false,
  })
  let read = (): Promise<SubagentDescendantListEntry[]> => Promise.resolve(active.map(entry))
  if (runtime) {
    await ctx.plugin(SubagentRuntime)
    vi.spyOn(ctx.subagents, 'listDescendants').mockImplementation(() => read())
  } else {
    ctx.provide('subagents', { listDescendants: () => read() })
  }
  // Register from a plugin context like Crew's formation, which injects these
  // services; the listener itself is untagged, as formation's is.
  await ctx.plugin({
    name: 'crew-concurrency-fixture',
    inject: ['agents', 'sessions', 'subagents', 'tools'],
    apply: (inner) => { startCrewConcurrency(inner, () => ({ get: () => ({ maxActiveChildren: limit }) })) },
  })
  const test: Harness = { ctx, parent, active, readDescendants: (next) => { read = next } }
  for (const name of ['worker', 'planner', 'reviewer']) {
    ctx.effect(() => ctx.tools.register(defineContentToolFixture({
      name, description: `${name} fixture`, parameters: {},
      execute: async (_args, exec) => {
        if (name === 'worker') await onWorker?.(test, exec)
        return [{ type: 'text', text: 'accepted' }]
      },
    })), `crew concurrency fixture: ${name}`)
  }
  return test
}

let callSequence = 0
function call(test: Harness, agent = test.parent, id?: string) {
  return executeModelToolFixture(test.ctx, {
    callId: ToolCallId(id ?? `concurrency-${++callSequence}`),
    name: 'worker', arguments: { prompt: 'work' },
    agent, signal: new AbortController().signal,
  })
}

function activeRole(test: Harness): Session {
  const session = test.ctx.sessions.create(SessionId(`active-role-${test.active.length}`), {
    meta: { agentPreset: 'crew-worker' },
  })
  test.active.push(session)
  return session
}

function openTurn(agent: Agent): void {
  agent.session.append('turn/start', { turn: 1 })
}

function notice(agent: Agent): void {
  agent.session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'child settled' }],
    source: {
      kind: 'subagent-settled', form: 'notice', summary: 'settled',
      stopReason: 'completed', senderSessionId: SessionId('settled-child'),
    },
  }), { surfaceOp: 'append' })
}

function runInfo(root: Agent, child: Session, parentSessionId: SessionId = root.id): SubagentRunInfo {
  return {
    runId: SubagentRunId(`run-${child.id}`),
    provider: 'spawn',
    parentSessionId,
    id: child.id,
    local: true,
  }
}

/** Publish the edge the subagent manager emits once a child is resident, through its tree-root carrier. */
function publishChild(root: Agent, child: Session, parentSessionId: SessionId = root.id): void {
  root.ctx.events.emit(agentCarrier(root), 'subagent/start', runInfo(root, child, parentSessionId))
}

/** Publish the exact delegation handoff after its catalog commit. */
function publishMaterialized(ctx: Context, token: ToolExecutionToken, child: Session): void {
  ctx.emit('subagent/materialized', token, child.id)
}

/** End a published role residency through the same tree-root carrier. */
function publishEnd(root: Agent, child: Session): void {
  root.ctx.events.emit(agentCarrier(root), 'subagent/end', {
    ...runInfo(root, child), stopReason: 'completed',
  })
}

describe('Crew role concurrency', () => {
  it('refuses a new role at the configured active limit and admits after settlement', async () => {
    const test = await harness({ limit: 1 })
    activeRole(test)
    await expect(call(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_CONCURRENCY_ERROR_INFO } })

    test.active.splice(0)
    await expect(call(test)).resolves.toMatchObject({ isError: false })
  })

  it('reserves concurrent admissions before either command settles', async () => {
    const test = await harness({ limit: 1 })
    const gate = Promise.withResolvers<undefined>()
    const entered = Promise.withResolvers<undefined>()
    test.ctx.on('tools/execute', async (exec, next) => {
      if (exec.name !== 'worker') return next()
      entered.resolve(undefined)
      await gate.promise
      return next()
    })
    const first = call(test)
    await entered.promise
    await expect(call(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_CONCURRENCY_ERROR_INFO } })

    gate.resolve(undefined)
    await expect(first).resolves.toMatchObject({ isError: false })
    await expect(call(test)).resolves.toMatchObject({ isError: false })
  })

  it('admits only one of two calls that enter the tree read in the same tick', async () => {
    const test = await harness({ limit: 1 })
    const gate = Promise.withResolvers<undefined>()
    const bothReading = Promise.withResolvers<undefined>()
    let reading = 0
    test.readDescendants(async () => {
      reading += 1
      if (reading === 2) bothReading.resolve(undefined)
      await gate.promise
      return []
    })
    const first = call(test)
    const second = call(test)
    await bothReading.promise
    gate.resolve(undefined)

    const outcomes = await Promise.all([first, second])
    expect(outcomes.map(outcome => outcome.isError)).toEqual([false, true])
    expect(outcomes[1]).toMatchObject({ error: { info: CREW_CONCURRENCY_ERROR_INFO } })
    // The refused call released its reservation, so the admitted one still fits alone.
    await expect(call(test)).resolves.toMatchObject({ isError: false })
  })

  it('deduplicates a materialized child and the active tree entry at handoff', async () => {
    const test = await harness({ limit: 2 })
    const gate = Promise.withResolvers<undefined>()
    const entered = Promise.withResolvers<ToolExecutionToken>()
    let held = false
    test.ctx.on('tools/execute', async (exec, next) => {
      if (exec.name !== 'worker' || held) return next()
      held = true
      entered.resolve(exec.token)
      await gate.promise
      return next()
    })
    const first = call(test)
    const token = await entered.promise

    const child = activeRole(test)
    publishChild(test.parent, child)
    publishMaterialized(test.ctx, token, child)
    // The catalog row and exact handoff now describe one running role. Counting
    // both would deny this call at the limit of two.
    await expect(call(test)).resolves.toMatchObject({ isError: false })

    gate.resolve(undefined)
    await expect(first).resolves.toMatchObject({ isError: false })
  })

  it('receives the publication from the real subagent service', async () => {
    const started = Promise.withResolvers<SessionId>()
    const gate = Promise.withResolvers<undefined>()
    let delegated = false
    const test = await harness({
      limit: 2,
      runtime: true,
      onWorker: async (current, exec) => {
        if (delegated) return
        delegated = true
        const activation = await current.ctx.subagents.startActivation({
          provider: 'role-spawn',
          label: 'worker',
          agentPreset: 'crew-worker',
          prompt: [{ type: 'text', text: 'role work' }],
          parent: current.parent,
          signal: new AbortController().signal,
          delivery: 'caller',
        })
        const child = current.ctx.sessions.get(activation.childId)
        if (child === undefined) throw new Error('published child has no Session')
        current.active.push(child)
        publishMaterialized(current.ctx, exec.token, child)
        started.resolve(activation.childId)
        await gate.promise
      },
    })
    const agentPreset = await test.ctx.sessionProjections.register(agentPresetProjectionDefinition)
    test.ctx.provide('agentPresets', {
      mount: () => Promise.resolve({ id: 'crew-worker' }),
      presetForSession: (session: Session) => agentPreset.stateOf(session),
    } as never)
    test.ctx.llm.registerAdapter(['mock'], new MockAdapter([textResponse('role done')]))
    test.ctx.subagents.registerProvider({
      name: 'role-spawn',
      capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true },
      inheritsParentContext: false,
      prepareContinuable: () => Promise.resolve({}),
    })

    const first = call(test)
    const childId = await started.promise
    expect(test.ctx.sessions.get(childId)?.header.agentPreset).toBe('crew-worker')

    // One role is now a running descendant. If Crew's listener had not received
    // the service's own edge, the held reservation would count that role twice
    // and deny this second call.
    await expect(call(test)).resolves.toMatchObject({ isError: false })

    gate.resolve(undefined)
    await expect(first).resolves.toMatchObject({ isError: false })
  })

  it('holds the reservation after start until the exact child is cataloged', async () => {
    const test = await harness({ limit: 1 })
    const gate = Promise.withResolvers<undefined>()
    const entered = Promise.withResolvers<ToolExecutionToken>()
    test.ctx.on('tools/execute', async (exec, next) => {
      if (exec.name !== 'worker') return next()
      entered.resolve(exec.token)
      await gate.promise
      return next()
    })
    const first = call(test)
    const token = await entered.promise
    const child = test.ctx.sessions.create(SessionId('start-before-catalog'), {
      meta: { agentPreset: 'crew-worker' },
    })

    publishChild(test.parent, child)
    // The start edge is visible but the tree read still has no catalog row.
    await expect(call(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_CONCURRENCY_ERROR_INFO } })

    test.active.push(child)
    publishMaterialized(test.ctx, token, child)
    await expect(call(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_CONCURRENCY_ERROR_INFO } })
    gate.resolve(undefined)
    await expect(first).resolves.toMatchObject({ isError: false })
    // Tool settlement does not settle the child, whose running entry still owns the slot.
    await expect(call(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_CONCURRENCY_ERROR_INFO } })

    test.active.splice(0)
    publishEnd(test.parent, child)
    await expect(call(test)).resolves.toMatchObject({ isError: false })
  })

  it('does not let a continuation start consume an unrelated reservation', async () => {
    const test = await harness({ limit: 2 })
    const gate = Promise.withResolvers<undefined>()
    const entered = Promise.withResolvers<undefined>()
    test.ctx.on('tools/execute', async (exec, next) => {
      if (exec.name !== 'worker') return next()
      entered.resolve(undefined)
      await gate.promise
      return next()
    })
    const first = call(test)
    await entered.promise
    const resumed = activeRole(test)

    // send_message and cold resume emit subagent/start without a fresh
    // tool-subagent materialization. The pending delegation must keep its slot.
    publishChild(test.parent, resumed)
    await expect(call(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_CONCURRENCY_ERROR_INFO } })

    gate.resolve(undefined)
    await expect(first).resolves.toMatchObject({ isError: false })
    await expect(call(test)).resolves.toMatchObject({ isError: false })
  })

  it('releases unpublished reservations on tool and tree-read failures', async () => {
    let attempts = 0
    const test = await harness({
      limit: 1,
      onWorker: async () => {
        attempts += 1
        if (attempts === 1) throw new Error('start failed')
      },
    })
    await expect(call(test)).resolves.toMatchObject({ isError: true })
    await expect(call(test)).resolves.toMatchObject({ isError: false })

    test.readDescendants(() => Promise.reject(new Error('tree read failed')))
    await expect(call(test)).resolves.toMatchObject({ isError: true })
    test.readDescendants(() => Promise.resolve([]))
    await expect(call(test)).resolves.toMatchObject({ isError: false })
  })

  it('counts duplicate provider call ids as separate materializing executions', async () => {
    const test = await harness({ limit: 4 })
    const gate = Promise.withResolvers<undefined>()
    let entered = 0
    test.ctx.on('tools/execute', async (exec, next) => {
      if (exec.name !== 'worker') return next()
      entered++
      await gate.promise
      return next()
    })
    const first = call(test, test.parent, 'duplicate-call')
    const second = call(test, test.parent, 'duplicate-call')
    const third = call(test)
    const fourth = call(test)
    await vi.waitFor(() => { expect(entered).toBe(4) })
    await expect(call(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_CONCURRENCY_ERROR_INFO } })

    gate.resolve(undefined)
    await expect(Promise.all([first, second, third, fourth])).resolves.toEqual([
      expect.objectContaining({ isError: false }),
      expect.objectContaining({ isError: false }),
      expect.objectContaining({ isError: false }),
      expect.objectContaining({ isError: false }),
    ])
    await expect(call(test)).resolves.toMatchObject({ isError: false })
  })

  it('refuses new work in a settlement-only turn while another role is active', async () => {
    const test = await harness({ limit: 4 })
    openTurn(test.parent)
    notice(test.parent)
    activeRole(test)
    await expect(call(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_CONCURRENCY_ERROR_INFO } })

    test.parent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Continue with the replacement' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await expect(call(test)).resolves.toMatchObject({ isError: false })
  })

  it('allows a settlement turn after the last role settles', async () => {
    const test = await harness({ limit: 4 })
    openTurn(test.parent)
    notice(test.parent)
    await expect(call(test)).resolves.toMatchObject({ isError: false })
  })

  it('uses the projected Crew selection without an agent-preset registry service', async () => {
    const test = await harness({ limit: 1, agentPreset: 'standard' })
    await test.ctx.sessionProjections.register(agentPresetProjectionDefinition)
    activeRole(test)
    await expect(call(test)).resolves.toMatchObject({ isError: false })

    test.parent.session.append('agent-preset/selected', { agentPreset: 'crew' })
    expect(test.parent.session.header.agentPreset).toBe('standard')
    await expect(call(test)).resolves.toMatchObject({ isError: true, error: { info: CREW_CONCURRENCY_ERROR_INFO } })
  })

  it('leaves non-Crew presets unchanged', async () => {
    const test = await harness({ limit: 1, agentPreset: 'standard' })
    activeRole(test)
    await expect(call(test)).resolves.toMatchObject({ isError: false })
  })
})
