/**
 * Worker-route children re-resolve their LLM route from the Host setting on
 * every later activation instead of the route baked at creation.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as LlmRetry from '@deepseek-ai/dsh-llm-retry'
import { defineContentToolFixture, executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'
import { mountWorkingDirectoryFixture } from '../../subagent/tests/working-directory-fixture.ts'
import { loadStoredSession } from '../../subagent/tests/persistence-helpers.ts'
import { TestSessionQuery } from '../../subagent/tests/test-session-query.ts'
import SubagentModelSelectionConfig from '../src/model-selection-settings.ts'
import SubagentWorkerRouteConfig, { SUBAGENT_WORKER_ROUTE_SETTINGS_NAMESPACE } from '../src/worker-route-settings.ts'
import { SubagentRouteSettingsRegistry } from '../src/route-settings-registry.ts'
import * as tool from '../src/index.ts'

const PARENT = SessionId('worker-route-parent')
const TEST_TIMEOUT_MS = 30_000
const REASONING = {
  efforts: [
    { id: ReasoningEffortId('low'), name: 'Low' },
    { id: ReasoningEffortId('high'), name: 'High' },
  ],
  defaultEffort: ReasoningEffortId('high'),
} as const

const roots: string[] = []
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true })
})

/** One process lifetime over a persistence root that outlives a restart. */
interface Stack {
  ctx: Context
  adapter: MockAdapter
  live: Awaited<ReturnType<typeof liveConfig>>
}

/**
 * Mount the local delegation stack over one persistence root. The caller owns
 * the parent Agent, so a restarted process resumes the same durable one.
 * @param root - persistence root shared across process lifetimes.
 * @param route - the stored worker route this process starts with.
 * @param withModelSelection - also expose model-facing route selection.
 * @param script - optional adapter responses; defaults to successful replies.
 * @returns the context, the scripted adapter, and the editable setting.
 */
async function mountStack(
  root: string,
  route: { provider: string; model: string; reasoningEffort: string },
  withModelSelection = false,
  script?: ConstructorParameters<typeof MockAdapter>[0],
): Promise<Stack> {
  const ctx = new Context()
  await ctx.plugin(SubagentRouteSettingsRegistry)
  const live = await liveConfig(ctx, SubagentWorkerRouteConfig, {
    namespace: SUBAGENT_WORKER_ROUTE_SETTINGS_NAMESPACE,
    ...route,
  })
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root })
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  if (withModelSelection) {
    await ctx.plugin(SubagentModelSelectionConfig, {
      enabled: true,
      allowedModels: [{ provider: 'alpha', model: 'selected-model' }],
    })
  }
  const adapter = new MockAdapter(script ?? Array.from({ length: 6 }, () => textResponse('done')), REASONING)
  ctx.llm.registerAdapter(['mock', 'alpha'], adapter)
  return { ctx, adapter, live }
}

/**
 * Install the delegation tool; model selection installs per Session, so that
 * mode needs the parent whose scope receives it.
 */
async function installTool(ctx: Context, parent?: Agent, withModelSelection = false): Promise<void> {
  if (!withModelSelection) {
    await ctx.plugin(tool, { provider: 'spawn', routeSettingsNamespace: SUBAGENT_WORKER_ROUTE_SETTINGS_NAMESPACE })
    return
  }
  if (parent === undefined) throw new Error('model-selection installation requires its parent Agent')
  const fiber = parent.ctx.inject(tool.inject, async (runtimeCtx) => {
    await tool.apply(runtimeCtx, { provider: 'spawn', routeSettingsNamespace: SUBAGENT_WORKER_ROUTE_SETTINGS_NAMESPACE, modelSelection: true })
  })
  await fiber.await()
}

/** Create the durable parent both a first run and a restart resume. */
async function createParent(ctx: Context): Promise<Agent> {
  const { agent } = await ctx.agents.create({
    sessionId: PARENT,
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  return agent
}

/** Run one delegation through the real ToolRuntime pipeline. */
async function delegate(
  ctx: Context,
  parent: Agent,
  args: Record<string, unknown> = {},
): Promise<SessionId> {
  const result = await executeModelToolFixture(ctx, {
    signal: new AbortController().signal,
    callId: ToolCallId('call-worker-route-reselection'),
    name: 'subagent',
    arguments: { description: 'run the task', prompt: 'do the thing', ...args },
    agent: parent,
  })
  if (result.isError) throw new Error(`delegation failed: ${JSON.stringify(result.error)} ${JSON.stringify(result.content)}`)
  const { name } = result.value as { kind: 'activation'; name: string }
  return ctx.subagents.resolveName(parent, name, new AbortController().signal)
}

/** Requests the scripted adapter served for one exact Session, in order. */
function requestsFor(adapter: MockAdapter, sessionId: SessionId) {
  return adapter.requests.filter(request => request.sessionId === sessionId)
}

/**
 * Continue one child and wait for its next request and settlement. The parent
 * also runs a turn for the child's completion notice, so every assertion reads
 * the child's own requests rather than the adapter's complete history.
 */
async function continueChild(ctx: Context, parent: Agent, childId: SessionId, adapter: MockAdapter): Promise<void> {
  const before = requestsFor(adapter, childId).length
  await ctx.subagents.sendMessage(parent, childId, [{ type: 'text', text: 'carry on' }], {
    signal: new AbortController().signal,
  })
  await vi.waitFor(() => { expect(requestsFor(adapter, childId).length).toBe(before + 1) }, { timeout: 10_000 })
  await vi.waitFor(() => { expect(ctx.agents.get(childId)).toBeUndefined() }, { timeout: 10_000 })
}

describe('worker-route re-resolution', () => {
  it('marks the live child and re-routes its next turn after the setting changes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-worker-route-reselection-'))
    roots.push(root)
    const { ctx, adapter, live } = await mountStack(root, { provider: 'mock', model: 'model-a', reasoningEffort: 'high' })
    await installTool(ctx)
    const parent = await createParent(ctx)
    const childId = await delegate(ctx, parent)
    // The live install is only half the contract: the marker it appends is what
    // a later activation reads after this Agent is gone.
    await vi.waitFor(async () => {
      const loaded = await loadStoredSession(ctx.sessionPersistence, childId)
      expect(loaded.events.some(event => event.type === 'subagent/worker-route')).toBe(true)
    }, { timeout: 10_000 })
    expect(requestsFor(adapter, childId)[0]?.model).toBe('model-a')

    await live.update({ model: 'model-b' })
    await continueChild(ctx, parent, childId, adapter)

    expect(requestsFor(adapter, childId)[1]?.model).toBe('model-b')
    expect(requestsFor(adapter, childId)[1]?.reasoningEffort).toBe('high')
    const loaded = await loadStoredSession(ctx.sessionPersistence, childId)
    expect(loaded.events.flatMap(event =>
      event.type === 'request/header' ? [event.data.header.config.model] : [])).toEqual(['model-a', 'model-b'])
    // Exactly one installation owns the notice: a second one would append it twice.
    const notices = loaded.events.filter(event =>
      event.type === 'user/message' && event.data.source.kind === 'model-selection')
    expect(notices).toHaveLength(1)
    const noticeText = notices[0]?.type === 'user/message'
      ? notices[0].data.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
      : ''
    expect(noticeText).toContain('generated by model-a')
    expect(noticeText).toContain('the session continues with model-b')
    await ctx.fiber.dispose()
  }, TEST_TIMEOUT_MS)

  it('re-resolves from the durable marker after a restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-worker-route-restart-'))
    roots.push(root)
    const first = await mountStack(root, { provider: 'mock', model: 'model-a', reasoningEffort: 'high' })
    await installTool(first.ctx)
    const parent = await createParent(first.ctx)
    const childId = await delegate(first.ctx, parent)
    await vi.waitFor(() => { expect(first.ctx.agents.get(childId)).toBeUndefined() }, { timeout: 10_000 })
    await first.ctx.fiber.dispose()

    // A second process over the same store: the child Agent is re-created from
    // its log, and only the marker can select the installation.
    const second = await mountStack(root, { provider: 'mock', model: 'model-c', reasoningEffort: 'low' })
    await installTool(second.ctx)
    const { agent: resumedParent } = await second.ctx.agents.resume({
      resumeSessionId: PARENT,
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    await continueChild(second.ctx, resumedParent, childId, second.adapter)

    expect(requestsFor(second.adapter, childId)[0]?.model).toBe('model-c')
    const loaded = await loadStoredSession(second.ctx.sessionPersistence, childId)
    const headers = loaded.events.filter(event => event.type === 'request/header')
    expect(headers.at(-1)?.data.header.config.model).toBe('model-c')
    await second.ctx.fiber.dispose()
  }, TEST_TIMEOUT_MS)

  it('keeps the persisted route when a cold child resume has no live parent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-worker-route-cold-child-'))
    roots.push(root)
    const first = await mountStack(root, { provider: 'mock', model: 'model-a', reasoningEffort: 'high' })
    let childId: SessionId
    try {
      await installTool(first.ctx)
      const parent = await createParent(first.ctx)
      childId = await delegate(first.ctx, parent)
      await vi.waitFor(() => { expect(first.ctx.agents.get(childId)).toBeUndefined() }, { timeout: 10_000 })
      expect(requestsFor(first.adapter, childId)[0]?.model).toBe('model-a')
    } finally {
      await first.ctx.fiber.dispose()
    }

    const second = await mountStack(root, { provider: 'mock', model: 'model-c', reasoningEffort: 'low' })
    try {
      await installTool(second.ctx)
      expect(second.ctx.sessions.get(PARENT)).toBeUndefined()
      const { agent: resumedChild } = await second.ctx.agents.resume({ resumeSessionId: childId })

      expect(second.ctx.sessions.get(PARENT)).toBeUndefined()
      expect(resumedChild.model.current()).toEqual({ provider: 'mock', model: 'model-a', reasoningEffort: 'high' })
    } finally {
      await second.ctx.fiber.dispose()
    }
  }, TEST_TIMEOUT_MS)

  it('keeps the route an explicit per-call selection named', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-worker-route-explicit-'))
    roots.push(root)
    const { ctx, adapter, live } = await mountStack(
      root,
      { provider: 'mock', model: 'model-a', reasoningEffort: 'high' },
      true,
    )
    const parent = await createParent(ctx)
    await installTool(ctx, parent, true)
    const childId = await delegate(ctx, parent, { provider: 'alpha', model: 'selected-model' })
    expect(requestsFor(adapter, childId)[0]?.provider).toBe('alpha')
    const loaded = await loadStoredSession(ctx.sessionPersistence, childId)
    expect(loaded.events.some(event => event.type === 'subagent/worker-route')).toBe(false)

    await live.update({ model: 'model-b' })
    await continueChild(ctx, parent, childId, adapter)

    expect(requestsFor(adapter, childId)[1]?.provider).toBe('alpha')
    expect(requestsFor(adapter, childId)[1]?.model).toBe('selected-model')
    await ctx.fiber.dispose()
  }, TEST_TIMEOUT_MS)

  it('installs the re-resolution once when two opted-in rows resume the same child', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-worker-route-two-rows-'))
    roots.push(root)
    const { ctx, adapter, live } = await mountStack(root, { provider: 'mock', model: 'model-a', reasoningEffort: 'high' })
    await ctx.plugin(tool, { provider: 'spawn', routeSettingsNamespace: SUBAGENT_WORKER_ROUTE_SETTINGS_NAMESPACE })
    await ctx.plugin(tool, { provider: 'spawn', routeSettingsNamespace: SUBAGENT_WORKER_ROUTE_SETTINGS_NAMESPACE, toolName: 'subagent-second' })
    const parent = await createParent(ctx)
    const childId = await delegate(ctx, parent)
    await vi.waitFor(() => { expect(ctx.agents.get(childId)).toBeUndefined() }, { timeout: 10_000 })

    // The resume announces the re-created child to BOTH rows' listeners, but
    // only one installation may own the model-change notice.
    await live.update({ model: 'model-b' })
    await continueChild(ctx, parent, childId, adapter)

    expect(requestsFor(adapter, childId).at(-1)?.model).toBe('model-b')
    const loaded = await loadStoredSession(ctx.sessionPersistence, childId)
    const notices = loaded.events.filter(event =>
      event.type === 'user/message' && event.data.source.kind === 'model-selection')
    expect(notices).toHaveLength(1)
    await ctx.fiber.dispose()
  }, TEST_TIMEOUT_MS)

  it('resumes a quota-failed child on a replacement route without automatic retry', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-worker-route-quota-'))
    roots.push(root)
    const { ctx, adapter, live } = await mountStack(
      root,
      { provider: 'mock', model: 'model-a', reasoningEffort: 'high' },
      false,
      [
        [{
          type: 'finish',
          reason: { kind: 'error', failure: { code: 'QUOTA', message: 'upstream 1005/exceed quota limit' } },
        }],
        ...Array.from({ length: 5 }, () => textResponse('done')),
      ],
    )
    try {
      await ctx.plugin(LlmRetry)
      await installTool(ctx)
      const parent = await createParent(ctx)
      ctx.effect(() => ctx.tools.register(defineContentToolFixture({
        name: 'readonly_probe',
        description: 'Read-only probe used to check the parent after a child failure.',
        parameters: {},
        execute: () => Promise.resolve([{ type: 'text', text: 'parent-alive' }]),
      })), 'worker-route-test: readonly probe')

      const childId = await delegate(ctx, parent)
      await vi.waitFor(() => { expect(ctx.agents.get(childId)).toBeUndefined() }, { timeout: 10_000 })
      await parent.whenIdle()
      await ctx.sessions.flush(parent.session)

      // The failure and its settlement have both fully settled. Nothing retried
      // the child or selected a replacement route behind the parent's back.
      expect(requestsFor(adapter, childId)).toHaveLength(1)
      expect(requestsFor(adapter, childId)[0]).toMatchObject({ provider: 'mock', model: 'model-a' })
      const failedChild = await loadStoredSession(ctx.sessionPersistence, childId)
      expect(failedChild.events.filter(event => event.type === 'model/selection')).toEqual([])
      const failedParent = await loadStoredSession(ctx.sessionPersistence, parent.id)
      const settlement = failedParent.events.find(event =>
        event.type === 'user/message'
        && event.data.source.kind === 'subagent-settled'
        && event.data.source.senderSessionId === childId)
      const settlementText = settlement?.type === 'user/message'
        ? settlement.data.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
        : ''
      expect(settlementText).toContain('failed before it finished')
      expect(settlementText).toContain('upstream 1005/exceed quota limit (QUOTA)')
      const settlementSource = settlement?.type === 'user/message' ? settlement.data.source : undefined
      expect(settlementSource).toMatchObject({
        failure: { message: 'upstream 1005/exceed quota limit', code: 'QUOTA' },
        modelRoute: { provider: 'mock', model: 'model-a', reasoningEffort: 'high' },
      })

      expect(ctx.agents.get(parent.id)).toBe(parent)
      const probe = await executeModelToolFixture(ctx, {
        signal: new AbortController().signal,
        callId: ToolCallId('call-parent-readonly-after-quota'),
        name: 'readonly_probe',
        arguments: {},
        agent: parent,
      })
      expect(probe).toMatchObject({ isError: false, value: [{ type: 'text', text: 'parent-alive' }] })

      await live.update({ provider: 'alpha', model: 'model-b', reasoningEffort: 'low' })
      await continueChild(ctx, parent, childId, adapter)
      await parent.whenIdle()

      const requests = requestsFor(adapter, childId)
      expect(requests).toHaveLength(2)
      expect(requests[1]).toMatchObject({ provider: 'alpha', model: 'model-b', reasoningEffort: 'low' })
      const recoveredChild = await loadStoredSession(ctx.sessionPersistence, childId)
      expect(recoveredChild.events.filter(event => event.type === 'model/selection').at(-1)?.data)
        .toMatchObject({ provider: 'alpha', model: 'model-b', reasoningEffort: 'low' })
    } finally {
      await ctx.fiber.dispose()
    }
  }, TEST_TIMEOUT_MS)
})
