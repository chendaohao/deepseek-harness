import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createUserMessage, HarnessError, MessageId, ReasoningEffortId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { agentPresetProjectionDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { defineContentToolFixture, executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as ToolSubagent from '@deepseek-ai/dsh-tool-subagent'
import { SubagentRouteSettingsRegistry } from '@deepseek-ai/dsh-tool-subagent/route-settings-registry'
import * as SubagentControl from '@deepseek-ai/dsh-tool-subagent-control'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { mountWorkingDirectoryFixture } from '../../../subagent/subagent/tests/working-directory-fixture.ts'
import { mountScriptedProvider } from '../../../subagent/tool-subagent/tests/scripted-provider.ts'
import CrewFormation from '../src/formation.ts'
import {
  CREW_RECOVERY_ERROR_INFO,
  CREW_RECOVERY_FAILURE_CODES,
  crewRecoveryProjectionDefinition,
  startCrewRecovery,
  type CrewRecoveryRoute,
} from '../src/recovery.ts'
import { recordCrewRoutes, replaceCrewRoleRoute } from '../src/routes.ts'
import type { CrewRouteSelection } from '../src/types.ts'

const NAMESPACES = {
  worker: 'recovery-worker-route',
  planner: 'recovery-planner-route',
  reviewer: 'recovery-reviewer-route',
} as const
const ROUTES = {
  worker: { provider: 'alpha', model: 'worker-a', reasoningEffort: 'high' },
  planner: { provider: 'alpha', model: 'planner-a', reasoningEffort: 'high' },
  reviewer: { provider: 'beta', model: 'reviewer-a', reasoningEffort: 'max' },
} as const
const OTHER = {
  worker: { provider: 'gamma', model: 'worker-b', reasoningEffort: 'low' },
  planner: { provider: 'gamma', model: 'planner-b', reasoningEffort: 'low' },
  reviewer: { provider: 'gamma', model: 'reviewer-b', reasoningEffort: 'low' },
} as const
const FORMATION: CrewRouteSelection = { presetId: 'a', presetName: 'A', routes: ROUTES }
const REPLACEMENT: CrewRouteSelection = { presetId: 'b', presetName: 'B', routes: OTHER }

function settlement(
  agentPreset: string | undefined,
  modelRoute: CrewRecoveryRoute | null,
  code = 'QUOTA',
) {
  return createUserMessage({
    content: [{ type: 'text', text: 'terminal settlement' }],
    source: {
      kind: 'subagent-settled',
      form: 'notice',
      summary: 'failed',
      stopReason: 'error',
      senderSessionId: SessionId('recovery-child'),
      ...agentPreset === undefined ? {} : { agentPreset },
      ...modelRoute === null ? {} : { modelRoute },
      failure: { code, message: 'terminal failure' },
    },
  })
}

function legacySettlement() {
  return createUserMessage({
    content: [{ type: 'text', text: 'legacy settlement' }],
    source: {
      kind: 'subagent-settled',
      form: 'notice',
      summary: 'legacy failure',
      stopReason: 'error',
      senderSessionId: SessionId('legacy-child'),
    },
  })
}

function appendSettlement(session: Session, message: ReturnType<typeof createUserMessage>): void {
  session.append('user/message', message, { surfaceOp: 'append' })
}

describe('crewRecovery projection', () => {
  it('keeps only the latest terminal block per role, ignores legacy notices, and clears on replacement', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(SessionProjectionRegistry)
    const handle = await ctx.sessionProjections.register(crewRecoveryProjectionDefinition)
    const session = Session.create(SessionId('recovery-fold'))

    for (const code of CREW_RECOVERY_FAILURE_CODES) {
      appendSettlement(session, settlement('crew-worker', { ...ROUTES.worker, model: `failed-${code}` }, code))
      expect(handle.stateOf(session).worker?.route).toMatchObject({ model: `failed-${code}` })
    }
    appendSettlement(session, settlement('crew-planner', ROUTES.planner, 'AUTH'))
    appendSettlement(session, settlement('crew-worker', OTHER.worker, 'RATE_LIMIT'))
    appendSettlement(session, legacySettlement())
    expect(handle.stateOf(session)).toMatchObject({
      worker: { route: { ...ROUTES.worker, model: 'failed-NO_CREDENTIAL_STORE' } },
      planner: { route: ROUTES.planner },
    })

    replaceCrewRoleRoute(session, 'worker', OTHER.worker)
    expect(handle.stateOf(session).worker).toBeUndefined()
    expect(handle.stateOf(session).planner).toMatchObject({ route: ROUTES.planner })
  })

  it('restores checkpoints with suffix replay and refolds an incompatible row', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(SessionProjectionRegistry)
    const handle = await ctx.sessionProjections.register(crewRecoveryProjectionDefinition)
    const session = Session.create(SessionId('recovery-checkpoint'))
    appendSettlement(session, settlement('crew-worker', ROUTES.worker))
    const checkpoint = ctx.sessionProjections.checkpoint(session)
    replaceCrewRoleRoute(session, 'worker', OTHER.worker)

    const floor = ctx.sessionProjections.restoreFloor(checkpoint) ?? SessionLogOffset(0)
    const restored = ctx.sessionProjections.restore(
      checkpoint,
      session.snapshotEvents().slice(floor),
      floor,
      session.header,
      SessionLogOffset(0),
    )
    expect(restored.checkpoint.crewRecovery?.val).toEqual(handle.stateOf(session))

    const incompatible = structuredClone(checkpoint)
    incompatible.crewRecovery!.ver = 999
    const replayed = ctx.sessionProjections.restore(
      incompatible,
      session.snapshotEvents(),
      SessionLogOffset(0),
      session.header,
      SessionLogOffset(0),
    )
    expect(replayed.checkpoint.crewRecovery?.val).toEqual(handle.stateOf(session))
  })
})

interface Harness {
  readonly ctx: Context
  readonly parent: Agent
  readonly target: Agent
  readonly formation: CrewFormation
  readonly calls: string[]
  readonly sendMessage: ReturnType<typeof vi.fn>
  readonly resolveName: ReturnType<typeof vi.fn>
  readonly inspectSession: ReturnType<typeof vi.fn>
}

async function harness(recordFormation = true, workerFailure?: string, workerFailureGate?: Promise<void>): Promise<Harness> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(SubagentRouteSettingsRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  for (const role of ['worker', 'planner', 'reviewer'] as const) {
    const namespace = NAMESPACES[role]
    ctx.effect(() => ctx.subagentRouteSettings.register(namespace, {
      current: () => ({ ...ROUTES[role], reasoningEffort: ReasoningEffortId(ROUTES[role].reasoningEffort) }),
    }), `crew recovery fixture: ${namespace}`)
  }

  const calls: string[] = []
  // The resolver closes over this holder, so it can be registered before the
  // target exists while still reading the exact Agent created below.
  const targetOf: { current?: Agent } = {}
  const resolveName = vi.fn(async (_caller: Agent, name: string, signal: AbortSignal) => {
    signal.throwIfAborted()
    if (name === 'unreadable') throw new Error('target unavailable')
    if (name === 'cold-worker') return SessionId('recovery-cold-target')
    const target = targetOf.current
    if (target === undefined) throw new Error('the recovery fixture has no delegation target yet')
    return target.id
  })
  const sendMessage = vi.fn(async () => MessageId('accepted-message'))
  const inspectSession = vi.fn(async (_id: SessionId, _read: (session: Session) => unknown, signal: AbortSignal) => {
    signal.throwIfAborted()
    return 'crew-worker'
  })
  ctx.provide('subagents', { resolveName, sendMessage, listDescendants: () => Promise.resolve([]) } as never)
  ctx.provide('sessionQuery', { inspectSession } as never)
  await ctx.plugin(SubagentControl)

  const { agent: parent } = await ctx.agents.create({
    sessionId: SessionId('recovery-parent'),
    agentOptions: { provider: 'mock', model: 'mock' },
    meta: { agentPreset: 'crew' },
  })
  targetOf.current = (await ctx.agents.create({
    sessionId: SessionId('recovery-target'),
    agentOptions: { provider: 'mock', model: 'mock' },
    meta: { agentPreset: 'crew-worker' },
  })).agent
  const service = new CrewFormation(ctx, NAMESPACES)
  await service[Service.init]()
  for (const role of ['worker', 'planner', 'reviewer'] as const) {
    ctx.effect(() => ctx.tools.register(defineContentToolFixture({
      name: role,
      description: `${role} test delegation`,
      parameters: {},
      execute: async () => {
        calls.push(role)
        if (role === 'worker' && workerFailureGate !== undefined) await workerFailureGate
        if (role === 'worker' && workerFailure !== undefined) {
          throw new HarnessError('credential unavailable', workerFailure)
        }
        return [{ type: 'text', text: `${role} allowed` }]
      },
    })), `crew recovery fixture: ${role} tool`)
  }
  if (recordFormation) recordCrewRoutes(parent.session, FORMATION)
  const target = targetOf.current
  if (target === undefined) throw new Error('the recovery fixture failed to create its delegation target')
  return { ctx, parent, target, formation: service, calls, sendMessage, resolveName, inspectSession }
}

let callSequence = 0
function call(test: Harness, agent: Agent, name: string, args: Record<string, unknown> = {}) {
  return executeModelToolFixture(test.ctx, {
    signal: new AbortController().signal,
    callId: ToolCallId(`recovery-call-${++callSequence}`),
    name,
    arguments: args,
    agent,
  })
}

describe('Crew recovery tool admission', () => {
  it('fails loudly when a declared route namespace has no serving row', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SubagentRouteSettingsRegistry)

    await expect(startCrewRecovery(ctx, NAMESPACES)).rejects.toThrow('has no serving row')
  })

  it.each(['worker', 'planner', 'reviewer'] as const)('denies %s on its blocked route with structured recovery guidance', async (role) => {
    const test = await harness()
    appendSettlement(test.parent.session, settlement(`crew-${role}`, ROUTES[role]))

    const result = await call(test, test.parent, role)
    expect(result).toMatchObject({ isError: true, error: { info: CREW_RECOVERY_ERROR_INFO } })
    if (result.isError) expect(result.error.message).toContain("session header's Change route action")
    expect(test.calls).toEqual([])
  })

  it('uses the route-settings fallback when the session recorded no formation', async () => {
    const test = await harness(false)
    appendSettlement(test.parent.session, settlement('crew-worker', ROUTES.worker))

    await expect(call(test, test.parent, 'worker')).resolves.toMatchObject({
      isError: true,
      error: { info: CREW_RECOVERY_ERROR_INFO },
    })
  })

  it('records a terminal preflight failure before any child exists', async () => {
    const test = await harness(true, 'MISSING_CREDENTIAL')
    const first = await call(test, test.parent, 'worker')
    expect(first).toMatchObject({ isError: true, error: { info: { code: 'MISSING_CREDENTIAL' } } })
    expect(test.formation.viewOf(test.parent.session).recoveryRequired).toEqual(['worker'])

    const second = await call(test, test.parent, 'worker')
    expect(second).toMatchObject({ isError: true, error: { info: CREW_RECOVERY_ERROR_INFO } })
    expect(test.calls).toEqual(['worker'])
  })

  it('attributes a delayed preflight failure to the route captured at call time', async () => {
    const gate = Promise.withResolvers<undefined>()
    const test = await harness(true, 'MISSING_CREDENTIAL', gate.promise)
    const first = call(test, test.parent, 'worker')
    await vi.waitFor(() => { expect(test.calls).toEqual(['worker']) })

    recordCrewRoutes(test.parent.session, REPLACEMENT)
    gate.resolve(undefined)
    await expect(first).resolves.toMatchObject({ isError: true, error: { info: { code: 'MISSING_CREDENTIAL' } } })
    expect(test.formation.viewOf(test.parent.session).recoveryRequired).toEqual([])

    recordCrewRoutes(test.parent.session, FORMATION)
    const retry = await call(test, test.parent, 'worker')
    expect(retry).toMatchObject({ isError: true, error: { info: CREW_RECOVERY_ERROR_INFO } })
  })

  it('allows a different provider and model without clearing the old block', async () => {
    const test = await harness()
    appendSettlement(test.parent.session, settlement('crew-worker', ROUTES.worker))
    recordCrewRoutes(test.parent.session, REPLACEMENT)

    await expect(call(test, test.parent, 'worker')).resolves.toMatchObject({ isError: false })
    expect(test.calls).toEqual(['worker'])
    expect(test.formation.viewOf(test.parent.session).recoveryRequired).toEqual([])
  })

  it('allows an effort-only change', async () => {
    const test = await harness()
    appendSettlement(test.parent.session, settlement('crew-worker', ROUTES.worker))
    recordCrewRoutes(test.parent.session, {
      ...FORMATION,
      routes: { ...ROUTES, worker: { ...ROUTES.worker, reasoningEffort: 'low' } },
    })

    await expect(call(test, test.parent, 'worker')).resolves.toMatchObject({ isError: false })
  })

  it('publishes the roles awaiting recovery with the formation view', async () => {
    const test = await harness()
    appendSettlement(test.parent.session, settlement('crew-worker', ROUTES.worker))
    expect(test.formation.viewOf(test.parent.session).recoveryRequired).toEqual(['worker'])

    replaceCrewRoleRoute(test.parent.session, 'worker', OTHER.worker)
    expect(test.formation.viewOf(test.parent.session).recoveryRequired).toEqual([])
  })

  it('accepts an explicit same-route recovery confirmation', async () => {
    const test = await harness()
    appendSettlement(test.parent.session, settlement('crew-worker', ROUTES.worker))
    replaceCrewRoleRoute(test.parent.session, 'worker', ROUTES.worker)

    await expect(call(test, test.parent, 'worker')).resolves.toMatchObject({ isError: false })
  })

  it('rejects a recovery confirmation when a newer failure arrives during preflight', async () => {
    const test = await harness()
    appendSettlement(test.parent.session, settlement('crew-worker', ROUTES.worker))
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const preflight = vi.spyOn(test.ctx.llm, 'preflightCall').mockImplementation(async () => {
      started.resolve(undefined)
      await release.promise
    })

    const pending = test.formation.replaceRole(test.parent, 'worker', OTHER.worker, new AbortController().signal)
    await started.promise
    appendSettlement(test.parent.session, settlement('crew-worker', ROUTES.worker))
    release.resolve(undefined)

    await expect(pending).rejects.toMatchObject({ code: 'crew/recovery-conflict' })
    expect(test.formation.viewOf(test.parent.session).recoveryRequired).toEqual(['worker'])
    expect(test.parent.session.snapshotEvents().filter(event => event.type === 'crew/route-replaced')).toEqual([])
    preflight.mockRestore()
  })

  it('fails closed without a failed route until explicit recovery', async () => {
    const test = await harness()
    appendSettlement(test.parent.session, settlement('crew-worker', null))
    recordCrewRoutes(test.parent.session, REPLACEMENT)
    await expect(call(test, test.parent, 'worker')).resolves.toMatchObject({
      isError: true,
      error: { info: CREW_RECOVERY_ERROR_INFO },
    })

    replaceCrewRoleRoute(test.parent.session, 'worker', OTHER.worker)
    await expect(call(test, test.parent, 'worker')).resolves.toMatchObject({ isError: false })
  })

  it('does not intercept another preset', async () => {
    const test = await harness()
    const { agent: other } = await test.ctx.agents.create({
      sessionId: SessionId('recovery-other-preset'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { agentPreset: 'standard' },
    })
    appendSettlement(other.session, settlement('crew-worker', ROUTES.worker))

    await expect(call(test, other, 'worker')).resolves.toMatchObject({ isError: false })
    expect(test.calls).toEqual(['worker'])
  })

  it('applies the gate after a blank standard Session selects Crew', async () => {
    const test = await harness()
    const agentPreset = await test.ctx.sessionProjections.register(agentPresetProjectionDefinition)
    // The service stub exposes the live projection value, not the immutable header.
    test.ctx.provide('agentPresets', { presetForSession: (session: Session) => agentPreset.stateOf(session) } as never)
    const { agent: blank } = await test.ctx.agents.create({
      sessionId: SessionId('recovery-blank-standard'),
      agentOptions: { provider: 'mock', model: 'mock' },
      meta: { agentPreset: 'standard' },
    })
    appendSettlement(blank.session, settlement('crew-worker', ROUTES.worker))
    await expect(call(test, blank, 'worker')).resolves.toMatchObject({ isError: false })

    blank.session.append('agent-preset/selected', { agentPreset: 'crew' })
    expect(blank.session.header.agentPreset).toBe('standard')
    await expect(call(test, blank, 'worker')).resolves.toMatchObject({
      isError: true,
      error: { info: CREW_RECOVERY_ERROR_INFO },
    })
  })

  it('denies send_message on the target role route and admits it after recovery', async () => {
    const test = await harness()
    appendSettlement(test.parent.session, settlement('crew-worker', ROUTES.worker))
    const args = { agent: 'worker-target', message: 'continue' }

    const denied = await call(test, test.parent, 'send_message', args)
    expect(denied).toMatchObject({ isError: true, error: { info: CREW_RECOVERY_ERROR_INFO } })
    expect(test.resolveName).toHaveBeenCalledOnce()
    expect(test.sendMessage).not.toHaveBeenCalled()

    replaceCrewRoleRoute(test.parent.session, 'worker', OTHER.worker)
    await expect(call(test, test.parent, 'send_message', args)).resolves.toMatchObject({ isError: false })
    expect(test.sendMessage).toHaveBeenCalledOnce()
  })

  it('reads a cold target through sessionQuery before applying its role block', async () => {
    const test = await harness()
    appendSettlement(test.parent.session, settlement('crew-worker', ROUTES.worker))

    await expect(call(test, test.parent, 'send_message', { agent: 'cold-worker', message: 'continue' }))
      .resolves.toMatchObject({ isError: true, error: { info: CREW_RECOVERY_ERROR_INFO } })
    expect(test.inspectSession).toHaveBeenCalledOnce()
    expect(test.inspectSession.mock.calls[0]?.[2]).toBeInstanceOf(AbortSignal)
    expect(test.sendMessage).not.toHaveBeenCalled()
  })

  it('fails closed when the message target cannot be read during a block', async () => {
    const test = await harness()
    appendSettlement(test.parent.session, settlement('crew-worker', ROUTES.worker))

    await expect(call(test, test.parent, 'send_message', { agent: 'unreadable', message: 'continue' }))
      .resolves.toMatchObject({ isError: true, error: { info: CREW_RECOVERY_ERROR_INFO } })
    expect(test.sendMessage).not.toHaveBeenCalled()
  })
})

interface RealDelegationHarness {
  readonly ctx: Context
  readonly parent: Agent
  readonly second: Agent
  readonly reader: Awaited<ReturnType<typeof startCrewRecovery>>
  readonly preflightCalls: readonly { provider: string; model: string }[]
  setRoutes(read: (session: Session | undefined) => ServedRoute): void
  call(agent: Agent, callId?: string): ReturnType<typeof executeModelToolFixture>
}

type ServedRoute = CrewRecoveryRoute & { readonly reasoningEffort: string }

/** Mount the actual delegation tool, manager, adapter boundary, and recovery listener together. */
async function realDelegationHarness(options: {
  preflight(route: { provider: string; model: string }): Promise<void>
  onStart?: () => Promise<void> | void
}): Promise<RealDelegationHarness> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(SubagentRouteSettingsRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime)

  let readRoute = (_session: Session | undefined): ServedRoute => ROUTES.worker
  const serve = (route: ServedRoute) => ({
    provider: route.provider,
    model: route.model,
    reasoningEffort: ReasoningEffortId(route.reasoningEffort),
  })
  for (const role of ['worker', 'planner', 'reviewer'] as const) {
    ctx.effect(() => ctx.subagentRouteSettings.register(NAMESPACES[role], {
      current: () => serve(role === 'worker' ? readRoute(undefined) : ROUTES[role]),
    }), `crew real recovery fixture: ${NAMESPACES[role]}`)
    if (role === 'worker') {
      ctx.effect(() => ctx.subagentRouteSettings.registerResolver(NAMESPACES.worker, {
        forSession: session => serve(readRoute(session)),
      }), 'crew real recovery fixture: session routes')
    }
  }
  const preflightCalls: { provider: string; model: string }[] = []
  ctx.llm.registerAdapter(['alpha', 'gamma'], new class extends MockAdapter {
    override preflight(provider: string, model: string): Promise<void> {
      preflightCalls.push({ provider, model })
      return options.preflight({ provider, model })
    }
  }([]))
  await mountScriptedProvider(ctx, {
    name: 'mock',
    ...options.onStart === undefined ? {} : { onStart: options.onStart },
  })
  await ctx.plugin(ToolSubagent, {
    provider: 'mock',
    toolName: 'worker',
    routeSettingsNamespace: NAMESPACES.worker,
  })
  const reader = await startCrewRecovery(ctx, NAMESPACES)
  const create = async (id: string) => (await ctx.agents.create({
    sessionId: SessionId(id),
    agentOptions: { provider: 'mock', model: 'mock' },
    meta: { agentPreset: 'crew' },
  })).agent
  const parent = await create('real-recovery-parent')
  const second = await create('real-recovery-parent-second')
  let sequence = 0
  return {
    ctx, parent, second, reader, preflightCalls,
    setRoutes: (read) => { readRoute = read },
    call: (agent, callId) => executeModelToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: ToolCallId(callId ?? `real-recovery-call-${++sequence}`),
      name: 'worker',
      arguments: { description: 'real route work', prompt: 'work' },
      agent,
    }),
  }
}

describe('Crew recovery attribution identity', () => {
  it('keeps concurrent same-id sessions on the routes their rejected preflights actually used', async () => {
    const admissionsEntered = Promise.withResolvers<undefined>()
    const releaseAdmissions = Promise.withResolvers<undefined>()
    const preflightsEntered = Promise.withResolvers<undefined>()
    const releasePreflights = Promise.withResolvers<undefined>()
    let preflightCount = 0
    const test = await realDelegationHarness({
      preflight: async () => {
        preflightCount += 1
        if (preflightCount === 2) preflightsEntered.resolve(undefined)
        await releasePreflights.promise
        throw new HarnessError('quota exhausted', 'QUOTA')
      },
    })
    const admittedFirst = { provider: 'alpha', model: 'admitted-first', reasoningEffort: 'high' }
    const admittedSecond = { provider: 'alpha', model: 'admitted-second', reasoningEffort: 'high' }
    const failedFirst = { provider: 'gamma', model: 'failed-first', reasoningEffort: 'low' }
    const failedSecond = { provider: 'gamma', model: 'failed-second', reasoningEffort: 'low' }
    const admittedRoutes = (session: Session | undefined) => session?.id === test.parent.id ? admittedFirst : admittedSecond
    const failedRoutes = (session: Session | undefined) => session?.id === test.parent.id ? failedFirst : failedSecond
    test.setRoutes(admittedRoutes)

    let admitted = 0
    test.ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.name === 'worker') {
        admitted += 1
        if (admitted === 2) admissionsEntered.resolve(undefined)
        await releaseAdmissions.promise
      }
      return next()
    })
    const shared = ToolCallId('shared-call-id')
    const first = test.call(test.parent, shared)
    const other = test.call(test.second, shared)
    await admissionsEntered.promise
    // Both recovery admissions captured A. The real delegation bodies resolve B.
    test.setRoutes(failedRoutes)
    releaseAdmissions.resolve(undefined)
    await preflightsEntered.promise
    releasePreflights.resolve(undefined)

    const outcomes = await Promise.all([first, other])
    expect(outcomes).toEqual([
      expect.objectContaining({ isError: true, error: expect.objectContaining({ info: expect.objectContaining({ code: 'QUOTA' }) }) }),
      expect.objectContaining({ isError: true, error: expect.objectContaining({ info: expect.objectContaining({ code: 'QUOTA' }) }) }),
    ])
    const failed = (session: Session) => session.snapshotEvents().filter(event => event.type === 'crew/route-failed')
    expect(failed(test.parent.session)).toHaveLength(1)
    expect(failed(test.second.session)).toHaveLength(1)
    // Exact equality pins each execution's complete route, including its effort.
    expect(failed(test.parent.session)[0]?.data.route).toEqual(failedFirst)
    expect(failed(test.second.session)[0]?.data.route).toEqual(failedSecond)
    expect(test.reader.required(test.parent.session)).toEqual(['worker'])
    expect(test.reader.required(test.second.session)).toEqual(['worker'])

    test.setRoutes(admittedRoutes)
    expect(test.reader.required(test.parent.session)).toEqual([])
    expect(test.reader.required(test.second.session)).toEqual([])
    test.setRoutes(failedRoutes)
    await expect(test.call(test.parent)).resolves.toMatchObject({
      isError: true,
      error: { info: CREW_RECOVERY_ERROR_INFO },
    })
    expect(test.preflightCalls).toHaveLength(2)
  })

  it('attributes a start failure to the route the real preflight accepted', async () => {
    const test = await realDelegationHarness({
      preflight: () => Promise.resolve(),
      onStart: () => { throw new HarnessError('quota exhausted', 'QUOTA') },
    })
    test.setRoutes(() => ROUTES.worker)
    test.ctx.on('tools/execute', async (exec, next) => {
      if (exec.name === 'worker') test.setRoutes(() => OTHER.worker)
      return next()
    })

    const result = await test.call(test.parent)
    expect(result).toMatchObject({ isError: true, error: { info: { code: 'QUOTA' } } })
    const failed = test.parent.session.snapshotEvents().filter(event => event.type === 'crew/route-failed')
    expect(failed).toHaveLength(1)
    expect(failed[0]?.data.route).toEqual(OTHER.worker)
    expect(test.reader.required(test.parent.session)).toEqual(['worker'])

    test.setRoutes(() => ROUTES.worker)
    expect(test.reader.required(test.parent.session)).toEqual([])
    test.setRoutes(() => OTHER.worker)
    await expect(test.call(test.parent)).resolves.toMatchObject({
      isError: true,
      error: { info: CREW_RECOVERY_ERROR_INFO },
    })
  })
})

describe('Crew recovery without a recorded formation', () => {
  it('confirms a blocked role default route instead of replacing it', async () => {
    const test = await harness(false)
    const preflight = vi.spyOn(test.ctx.llm, 'preflightCall').mockResolvedValue(undefined)
    appendSettlement(test.parent.session, settlement('crew-worker', ROUTES.worker))
    expect(test.formation.viewOf(test.parent.session).recoveryRequired).toEqual(['worker'])

    await expect(call(test, test.parent, 'worker')).resolves.toMatchObject({
      isError: true,
      error: { info: CREW_RECOVERY_ERROR_INFO },
    })

    await expect(test.formation.confirmRoleRoute(test.parent, 'worker', new AbortController().signal))
      .resolves.toEqual(ROUTES.worker)
    expect(test.formation.viewOf(test.parent.session).recoveryRequired).toEqual([])
    await expect(call(test, test.parent, 'worker')).resolves.toMatchObject({ isError: false })
    preflight.mockRestore()
  })

  it('rejects a confirmation when a newer failure arrived during validation', async () => {
    const test = await harness(false)
    appendSettlement(test.parent.session, settlement('crew-worker', ROUTES.worker))
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const preflight = vi.spyOn(test.ctx.llm, 'preflightCall').mockImplementation(async () => {
      started.resolve(undefined)
      await release.promise
    })

    const pending = test.formation.confirmRoleRoute(test.parent, 'worker', new AbortController().signal)
    await started.promise
    appendSettlement(test.parent.session, settlement('crew-worker', ROUTES.worker))
    release.resolve(undefined)

    await expect(pending).rejects.toMatchObject({ code: 'crew/recovery-conflict' })
    expect(test.formation.viewOf(test.parent.session).recoveryRequired).toEqual(['worker'])
    expect(test.parent.session.snapshotEvents().filter(event => event.type === 'crew/route-confirmed')).toEqual([])
    preflight.mockRestore()
  })
})
