import { onTestFinished, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CompactionPressure } from '@deepseek-ai/dsh-compaction'
import { createUserMessage, LlmError, ToolCallId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { registerCrewContext } from '../src/context.ts'

interface FixtureOptions {
  readonly currentTokens?: number
  readonly compactionThresholdTokens?: number
  readonly handoffRatio?: number
  readonly pressure?: CompactionPressure
  readonly measurementError?: Error
  readonly live?: boolean
  readonly sameTree?: boolean
  readonly compaction?: boolean
  readonly services?: boolean
}

let callSequence = 0

async function fixture(options: FixtureOptions = {}) {
  const ctx = new Context()
  const targetCtx = new Context()
  onTestFinished(async () => {
    await targetCtx.fiber.dispose()
    await ctx.fiber.dispose()
  })
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  new SessionProjectionRegistry(ctx)
  if (options.services !== false) new TokenMeter(ctx)

  const callerSession = Session.create(SessionId('crew-context-caller'))
  const targetSession = Session.create(SessionId('crew-context-target'))
  const caller = { id: callerSession.id, session: callerSession, ctx, options: {} } as Agent
  const target = { id: targetSession.id, session: targetSession, ctx: targetCtx, options: {} } as Agent
  let currentTokens = options.currentTokens ?? 100
  const measurePressure = vi.fn(async (): Promise<CompactionPressure> => {
    if (options.measurementError !== undefined) throw options.measurementError
    return options.pressure ?? {
      status: 'available',
      provider: 'provider',
      model: 'model',
      currentTokens,
      contextWindow: 10_000,
      compactionThresholdTokens: options.compactionThresholdTokens ?? 1_000,
    }
  })
  if (options.compaction !== false) targetCtx.provide('compaction', { measurePressure } as never)
  if (options.services !== false) {
    ctx.provide('agents', {
      get: (id: SessionId) => id === caller.id ? caller : id === target.id && options.live !== false ? target : undefined,
    } as never)
    ctx.provide('subagents', {
      resolveName: () => Promise.resolve(target.id),
      namesOf: (agent: Agent) => ({ self: agent === caller ? 'lead' : 'worker' }),
      rootOf: (agent: Agent) => agent === caller || agent === target && options.sameTree !== false
        ? caller
        : { id: SessionId('another-root') },
    } as never)
  }
  const fiber = await ctx.plugin({
    name: 'crew-context-fixture',
    inject: ['tools'],
    apply: (inner) => { registerCrewContext(inner, options.handoffRatio ?? 0.85) },
  })
  return {
    ctx,
    caller,
    target,
    fiber,
    measurePressure,
    setCurrentTokens: (value: number) => { currentTokens = value },
  }
}

function call(ctx: Context, caller: Agent | undefined, args: { agent: string; nextPrompt?: string }) {
  return executeModelToolFixture(ctx, {
    callId: ToolCallId(`crew-context-${++callSequence}`),
    name: 'crew_context',
    arguments: args,
    signal: new AbortController().signal,
    ...caller === undefined ? {} : { agent: caller },
  })
}

describe('crew_context', () => {
  it('continues below the handoff threshold without changing the target Session', async () => {
    const current = await fixture({ currentTokens: 100 })
    const before = current.target.session.snapshotEvents()

    const result = await call(current.ctx, current.caller, { agent: 'worker', nextPrompt: 'continue the milestone' })

    expect(result).toMatchObject({
      isError: false,
      value: {
        agent: 'worker',
        decision: 'continue',
        provider: 'provider',
        model: 'model',
        currentTokens: 100,
        contextWindow: 10_000,
        compactionThresholdTokens: 1_000,
        handoffThresholdTokens: 850,
      },
    })
    expect(current.target.session.snapshotEvents()).toEqual(before)
    expect(result.value).toHaveProperty('nextPromptTokens')
    expect(result.value).toHaveProperty('projectedTokens')
    expect(current.measurePressure).toHaveBeenCalledWith(current.target, expect.any(AbortSignal))
  })

  it('hands off when the exact projected prompt reaches the threshold', async () => {
    const current = await fixture()
    const nextPrompt = 'continue with exactly bounded work'
    const nextPromptTokens = current.ctx.tokenMeter.estimateMessage(createUserMessage({
      // Match the real relay: a separate sender-prefix block can itself cross the boundary.
      content: [
        { type: 'text', text: 'Agent lead sent a message: ' },
        { type: 'text', text: nextPrompt },
      ],
      source: { kind: 'user' },
    }))
    current.setCurrentTokens(850 - nextPromptTokens)

    const result = await call(current.ctx, current.caller, { agent: 'worker', nextPrompt })

    expect(result).toMatchObject({
      isError: false,
      value: { decision: 'handoff', nextPromptTokens, projectedTokens: 850, handoffThresholdTokens: 850 },
    })
  })

  it('recovers without another worker message at the compaction threshold', async () => {
    const current = await fixture({ currentTokens: 1_000 })

    const result = await call(current.ctx, current.caller, { agent: 'worker' })

    expect(result).toMatchObject({
      isError: false,
      value: { decision: 'recover', currentTokens: 1_000, projectedTokens: 1_000 },
    })
    if (result.isError) throw new Error('expected a recover result')
    expect(result.value).not.toHaveProperty('nextPromptTokens')
  })

  it('uses the configured handoff ratio', async () => {
    const current = await fixture({ currentTokens: 500, handoffRatio: 0.5 })

    const result = await call(current.ctx, current.caller, { agent: 'worker' })

    expect(result).toMatchObject({
      isError: false,
      value: { decision: 'handoff', currentTokens: 500, handoffThresholdTokens: 500 },
    })
  })

  it('reports a cold target and a target without pressure support as unavailable', async () => {
    const cold = await fixture({ live: false })
    const unsupported = await fixture({ compaction: false })

    expect(await call(cold.ctx, cold.caller, { agent: 'worker' })).toMatchObject({
      isError: false,
      value: {
        decision: 'unavailable',
        reason: 'Target agent is not live. Recover from existing reports and artifacts before choosing a continuation.',
      },
    })
    expect(await call(unsupported.ctx, unsupported.caller, { agent: 'worker' })).toMatchObject({
      isError: false,
      value: { decision: 'unavailable', reason: 'Target agent has no compaction pressure reader.' },
    })
  })

  it.each([
    ['unsupported', undefined],
    ['route-unavailable', undefined],
    ['context-window-unavailable', 'The target model declares no context window.'],
  ] as const)('preserves the unavailable reason %s', async (reason, expected) => {
    const current = await fixture({
      pressure: {
        status: 'unavailable',
        reason,
        ...reason === 'context-window-unavailable' ? { provider: 'provider', model: 'model' } : {},
      },
    })

    const result = await call(current.ctx, current.caller, { agent: 'worker' })

    expect(result).toMatchObject({ isError: false, value: { decision: 'unavailable' } })
    if (result.isError) throw new Error('expected an unavailable result')
    if (expected !== undefined) expect(result.value).toMatchObject({ reason: expected, provider: 'provider', model: 'model' })
    else expect(result.value).not.toHaveProperty('provider')
  })

  it('rejects a live raw id outside the caller tree before reading pressure', async () => {
    const current = await fixture({ sameTree: false })

    const result = await call(current.ctx, current.caller, { agent: 'raw-target-id' })

    expect(result).toMatchObject({
      isError: true,
      error: { info: { name: 'SubagentError', code: 'UNAUTHORIZED' } },
    })
    expect(current.measurePressure).not.toHaveBeenCalled()
  })

  it('uses the typed context failure for a missing caller or services', async () => {
    const missingCaller = await fixture()
    const missingServices = await fixture({ services: false })

    expect(await call(missingCaller.ctx, undefined, { agent: 'worker' })).toMatchObject({
      isError: true, error: { info: { name: 'ToolContextUnavailableError', code: 'TOOL_CONTEXT_UNAVAILABLE' } },
    })
    expect(await call(missingServices.ctx, missingServices.caller, { agent: 'worker' })).toMatchObject({
      isError: true, error: { info: { name: 'ToolContextUnavailableError', code: 'TOOL_CONTEXT_UNAVAILABLE' } },
    })
  })

  it('propagates model catalog failures instead of converting them to unavailable', async () => {
    const current = await fixture({ measurementError: new LlmError('catalog failed', 'NO_ADAPTER') })

    expect(await call(current.ctx, current.caller, { agent: 'worker' })).toMatchObject({
      isError: true,
      error: { info: { name: 'LlmError', code: 'NO_ADAPTER' } },
    })
  })

  it('unregisters with the contributing fiber', async () => {
    const current = await fixture()
    expect(current.ctx.tools.get('crew_context')).toBeDefined()

    await current.fiber.dispose()

    expect(current.ctx.tools.get('crew_context')).toBeUndefined()
  })
})
