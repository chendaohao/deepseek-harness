import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { emitAgentEvent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as control from '@deepseek-ai/dsh-tool-subagent-control'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { registerCrewWaitPolicy } from '../src/wait-policy.ts'

const contexts: Context[] = []
let callSequence = 0

afterEach(async () => {
  vi.useRealTimers()
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
})

async function fixture() {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true, systemPrompt: { includeRuntimeContext: false } })
  await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(control)
  const fiber = await ctx.plugin({
    name: 'crew-wait-policy-fixture',
    inject: ['tools'],
    apply: (inner) => { registerCrewWaitPolicy(inner) },
  })
  const handle = await ctx.agents.create({ sessionId: SessionId('crew-wait-policy') })
  expect(ctx.tools.get('wait_agent', handle.agent)).toBeDefined()
  return { ctx, fiber, agent: handle.agent }
}

/** Run through body admission or an early guard denial before advancing the wait deadline. */
async function runWait(ctx: Context, agent: Agent) {
  const entered = Promise.withResolvers<undefined>()
  const off = ctx.on('tools/execute', (exec, next) => {
    const result = next()
    if (exec.name === 'wait_agent' && exec.agent === agent) entered.resolve(undefined)
    return result
  })
  const result = executeToolFixture(ctx, {
    callId: ToolCallId(`crew-wait-${++callSequence}`),
    name: 'wait_agent',
    arguments: { timeout_ms: 10_000 },
    agent,
    signal: new AbortController().signal,
  })
  await Promise.race([entered.promise, result.then(() => undefined)])
  off()
  await vi.advanceTimersByTimeAsync(10_000)
  return result
}

describe('Crew wait policy', () => {
  it('refuses another empty wait and permits the wait that follows new input', async () => {
    const { ctx, agent } = await fixture()
    vi.useFakeTimers()

    const first = await runWait(ctx, agent)
    expect(first, JSON.stringify(first)).toMatchObject({ isError: false, value: { timedOut: true } })
    expect(await runWait(ctx, agent)).toMatchObject({
      isError: true,
      error: { info: { name: 'CrewWaitError', code: 'CREW_WAIT_REPEATED_TIMEOUT' } },
    })

    agent.inject(createUserMessage({ content: [{ type: 'text', text: 'settled' }], source: { kind: 'user' } }))
    expect(await runWait(ctx, agent)).toMatchObject({ isError: false, value: { timedOut: false } })
  })

  it('resets the empty-wait marker at an Agent status transition', async () => {
    const { ctx, agent } = await fixture()
    vi.useFakeTimers()
    expect(await runWait(ctx, agent)).toMatchObject({ isError: false, value: { timedOut: true } })

    emitAgentEvent(ctx, agent, 'agent/status', { status: 'idle' })

    expect(await runWait(ctx, agent)).toMatchObject({ isError: false, value: { timedOut: true } })
  })

  it('removes the guard with the contributing fiber', async () => {
    const { ctx, agent, fiber } = await fixture()
    vi.useFakeTimers()
    expect(await runWait(ctx, agent)).toMatchObject({ isError: false, value: { timedOut: true } })

    await fiber.dispose()

    expect(await runWait(ctx, agent)).toMatchObject({ isError: false, value: { timedOut: true } })
  })
})
