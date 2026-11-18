import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { mountWorkingDirectoryFixture } from '../../subagent/tests/working-directory-fixture.ts'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { ReasoningEffortId, ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SubagentRuntime, { resolveChildAgentOptions } from '@deepseek-ai/dsh-subagent'
import type { SubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as mock from './scripted-provider.ts'
import * as tool from '../src/index.ts'
import SubagentModelSelectionConfig from '../src/model-selection-settings.ts'
import {
  assertAllowedModelRoutes,
  assertAllowedModelSelection,
  preflightChildLlmRoute,
  requestedAgentOptions,
} from '../src/model-selection.ts'
import { callSubagent, modelSelectionSetupAgent, setup, text } from './harness.ts'

const REASONING = {
  efforts: [
    { id: ReasoningEffortId('low'), name: 'Low' },
    { id: ReasoningEffortId('high'), name: 'High' },
  ],
  defaultEffort: ReasoningEffortId('high'),
} as const

function parentWithRoute(
  options: Agent['options'] = {
    provider: 'alpha',
    model: 'parent-model',
    reasoningEffort: ReasoningEffortId('high'),
  },
): Agent {
  const id = SessionId('parent-with-route')
  return { id, options, session: Session.create(id) } as unknown as Agent
}

describe('requestedAgentOptions', () => {
  const PARENT = { provider: 'alpha', model: 'parent-model', reasoningEffort: ReasoningEffortId('high') }

  it('requires a complete explicit route for an effort override', () => {
    // An effort without provider and model has no route to resolve against:
    // the caller names all three or none (upstream's explicit-route contract).
    expect(() => requestedAgentOptions(undefined, { reasoning_effort: 'low' }, true, undefined, PARENT, false))
      .toThrow('child LLM `reasoning_effort` requires both `provider` and `model`')
  })

  it('applies a complete explicit route over the configured layer', () => {
    const configured = { provider: 'alpha', model: 'configured-model', reasoningEffort: ReasoningEffortId('high'), maxTokens: 321 }

    // A recorded Session policy admits the new route; the named effort rides it.
    expect(requestedAgentOptions(configured, { provider: 'alpha', model: 'other-model', reasoning_effort: 'low' }, true,
      { routes: [{ provider: 'alpha', model: 'other-model' }] }, PARENT, false))
      .toEqual({ provider: 'alpha', model: 'other-model', reasoningEffort: ReasoningEffortId('low'), maxTokens: 321 })
  })
})

describe('dsh-tool-subagent model selection', () => {
  it.each([
    { routes: [{ provider: '', model: 'model' }] },
    { routes: [{ provider: 'provider', model: '' }] },
    { routes: { provider: 'provider', model: 'model' } },
    { routes: [{ provider: 1, model: 'model' }] },
  ])('classifies malformed route settings (%j)', ({ routes }) => {
    expect(() => { assertAllowedModelRoutes(routes) }).toThrow(expect.objectContaining({
      name: 'SubagentError', code: 'INVALID_MODEL_SELECTION_SETTINGS',
    }))
  })

  it.each([true, false])('isolates invalid Host settings from ordinary delegation (modelSelection=%s)', async (modelSelection) => {
    for (const allowedModels of [[], [
      { provider: 'alpha', model: 'parent-model' },
      { provider: 'alpha', model: 'parent-model' },
    ]]) {
      let starts = 0
      const ctx = await setup({ provider: 'mock', modelSelection, modelDiscovery: true }, {
        onStart: () => { starts += 1 },
      })
      await ctx.plugin(SubagentModelSelectionConfig, { enabled: true, allowedModels })

      const ordinary = await callSubagent(ctx, { description: 'default route', prompt: 'do it' })
      expect(ordinary.isError).toBe(false)
      expect(starts).toBe(1)

      const selected = await callSubagent(ctx, {
        description: 'selected route', prompt: 'do it', provider: 'alpha', model: 'parent-model',
      })
      expect(selected.isError).toBe(true)
      expect(selected.error?.info).toEqual({
        name: 'SubagentError',
        code: modelSelection ? 'INVALID_MODEL_SELECTION_SETTINGS' : 'MODEL_SELECTION_DISABLED',
      })
      const discovered = await executeToolFixture(ctx, {
        signal: new AbortController().signal,
        callId: brandString<ToolCallId>('invalid-settings-discovery'),
        name: 'list_subagent_models',
        arguments: {},
        agent: modelSelectionSetupAgent(ctx),
      })
      expect(discovered.isError).toBe(true)
      expect(discovered.error?.info).toEqual({ name: 'SubagentError', code: 'INVALID_MODEL_SELECTION_SETTINGS' })
      expect(starts).toBe(1)
    }
  })

  it('uses the parent route when disabled Host settings retain duplicate routes', async () => {
    let starts = 0
    const parentRoute = { provider: 'alpha', model: 'parent-model' }
    const ctx = await setup({
      provider: 'mock', modelSelection: true, modelDiscovery: true, parentAgentOptions: parentRoute,
    }, { onStart: () => { starts += 1 } })
    await ctx.plugin(SubagentModelSelectionConfig, {
      enabled: false,
      allowedModels: [parentRoute, parentRoute],
    })
    ctx.llm.registerAdapter(['alpha'], new MockAdapter([]))

    const selected = await callSubagent(ctx, { description: 'parent route', prompt: 'do it', ...parentRoute })
    expect(selected.isError).toBe(false)
    expect(starts).toBe(1)
    const discovered = await executeToolFixture(ctx, {
      signal: new AbortController().signal,
      callId: brandString<ToolCallId>('disabled-settings-discovery'),
      name: 'list_subagent_models',
      arguments: parentRoute,
      agent: modelSelectionSetupAgent(ctx),
    })
    expect(discovered.isError).toBe(false)
    expect(text(discovered)).toContain('parent-model')
  })

  it('checks complete explicit routes against Session authorization or the current parent route', () => {
    const policy = { routes: [{ provider: 'alpha', model: 'allowed-model' }] }
    const parent = { provider: 'alpha', model: 'parent-model' }
    expect(() => {
      assertAllowedModelSelection(policy, parent, { provider: 'alpha', model: 'allowed-model' }, false)
    }).not.toThrow()
    expect(() => {
      assertAllowedModelSelection(policy, parent, parent, false)
    }).toThrow('alpha/parent-model')
    expect(() => {
      assertAllowedModelSelection(undefined, parent, parent, false)
    }).not.toThrow()
    expect(() => {
      assertAllowedModelSelection(undefined, parent, { provider: 'alpha', model: 'other-model' }, false)
    }).toThrow('explicit selection is limited to the parent route')
  })

  it('points route rejections to list_subagent_models only when the caller can call it', () => {
    const parent = { provider: 'alpha', model: 'parent-model' }
    const other = { provider: 'openai', model: 'other-model' }
    expect(() => { assertAllowedModelSelection(undefined, parent, other, true) })
      .toThrow('explicit selection is limited to the parent route. Call `list_subagent_models` to see the routes you may select.')
    expect(() => { assertAllowedModelSelection(undefined, parent, other, false) })
      .toThrow(/limited to the parent route\.$/)
    expect(() => { assertAllowedModelSelection(undefined, parent, other, false) })
      .not.toThrow('list_subagent_models')
  })

  it('leaves deployment or parent defaults outside the allowlist usable when the call selects nothing', async () => {
    let starts = 0
    const ctx = await setup(
      { provider: 'mock', withModelSelection: true },
      { onStart: () => { starts += 1 } },
    )
    const parent = modelSelectionSetupAgent(ctx)
    ;(parent as { options: Agent['options'] }).options = {
      provider: 'deployment-provider',
      model: 'deployment-model',
    }

    const result = await callSubagent(ctx, { description: 'default route', prompt: 'do it' })

    expect(result.isError).toBe(false)
    expect(starts).toBe(1)
  })
  it('exposes Session-authorized route fields and discovery when selection is enabled', async () => {
    const ctx = await setup({ provider: 'mock', withModelSelection: true })
    const agent = modelSelectionSetupAgent(ctx)
    const schema = ctx.tools.schemas(agent).find(entry => entry.name === 'subagent')!
    const props = (schema.parameters as { properties?: Record<string, unknown> }).properties ?? {}
    expect(Object.keys(props).sort()).toEqual([
      'description',
      'model',
      'name',
      'prompt',
      'provider',
      'reasoning_effort',
    ])
    expect(schema.description).not.toContain('list_subagent_models')
    expect(schema.description).not.toContain('Changing the route can prevent provider-side reuse')
    expect(ctx.tools.get('list_subagent_models', agent)).toBeDefined()
    expect(schema.description).not.toContain('alpha')

    const registration = ctx.llm.registerAdapter(['alpha'], new MockAdapter([]))
    const definition = ctx.tools.get('subagent', agent)
    registration.replace(['beta'])
    expect(ctx.tools.get('subagent', agent)).toBe(definition)
    expect(definition?.description).not.toContain('beta')
  })

  it('rejects route arguments for a backend without Agent options support', async () => {
    const ctx = await setup({ provider: 'mock' }, { capabilities: { agentOptions: false } })
    const result = await callSubagent(ctx, {
      description: 'unsupported route', prompt: 'do it', provider: 'alpha', model: 'parent-model',
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('model selection is disabled for this tool instance')
  })

  it('hides and rejects route fields without modelSelection', async () => {
    const ctx = await setup({ provider: 'mock', parentAgentOptions: { provider: 'alpha', model: 'parent-model' } })
    const schema = ctx.tools.schemas().find(entry => entry.name === 'subagent')!
    const props = (schema.parameters as { properties?: Record<string, unknown> }).properties ?? {}
    expect(Object.keys(props).sort()).toEqual(['description', 'name', 'prompt'])
    expect(schema.description).not.toContain('list_subagent_models')
    expect(ctx.tools.get('list_subagent_models')).toBeUndefined()

    for (const selection of [
      { provider: 'alpha', model: 'parent-model' },
      { reasoning_effort: 'low' },
    ]) {
      const result = await callSubagent(ctx, { description: 'forced route', prompt: 'do it', ...selection })
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('child model selection is disabled for this tool instance')
    }
  })

  it('tells the model when to set route fields and where provider ids come from', async () => {
    const routeDescriptions = (ctx: Awaited<ReturnType<typeof setup>>, name: string) => {
      const schema = ctx.tools.schemas(modelSelectionSetupAgent(ctx)).find(entry => entry.name === name)!
      const props = (schema.parameters as { properties: Record<string, { description: string }> }).properties
      return { tool: schema.description, provider: props['provider']!.description, effort: props['reasoning_effort']!.description }
    }
    const owner = await setup({ provider: 'mock', withModelSelection: true })
    expect(routeDescriptions(owner, 'subagent')).toEqual({
      tool: expect.not.stringContaining('reasoning_effort') as string,
      provider: 'LLM provider id for the subagent; requires `model`. Set only when the task needs a different model; '
        + 'omit `provider`, `model`, and `reasoning_effort` to run the subagent on your current model and reasoning effort. '
        + 'Use a provider id listed by `list_subagent_models`.',
      effort: 'Reasoning effort id; requires `provider` and `model`. Omit to use that model\'s default effort.',
    })
    expect(owner.tools.get('list_subagent_models', modelSelectionSetupAgent(owner))?.description).toBe(
      'Inspect the routes available for explicit subagent model selection. No arguments: authorized providers. '
      + '`provider`: that provider\'s authorized models. `provider` + `model`: that model and its reasoning efforts.',
    )

    const selectionOnly = await setup({ provider: 'mock', modelSelection: true })
    expect(routeDescriptions(selectionOnly, 'subagent').provider).not.toContain('list_subagent_models')
    const configured = await setup({
      provider: 'mock', modelSelection: true, agentOptions: { provider: 'alpha', model: 'configured-model' },
    })
    expect(routeDescriptions(configured, 'subagent').provider)
      .toContain('to run the subagent on the default model configured for this tool.')
  })

  it.each(['configured', 'provider'] as const)('rejects effort-only selection despite %s route defaults', async (source) => {
    const defaults = { provider: 'alpha', model: 'configured-model' }
    const start = vi.fn()
    const ctx = await setup({
      provider: 'mock', modelSelection: true,
      parentAgentOptions: { provider: 'alpha', model: 'parent-model' },
      ...source === 'configured' ? { agentOptions: defaults } : {},
    }, {
      onStart: start,
      ...source === 'provider' ? { agentRouteDefaults: defaults } : {},
    })
    const result = await callSubagent(ctx, {
      description: 'adjust effort', prompt: 'work', reasoning_effort: 'low',
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('`reasoning_effort` requires both `provider` and `model`')
    expect(start).not.toHaveBeenCalled()
  })

  it('keeps settings-owned route fields visible but rejects other routes without a Session policy', async () => {
    const ctx = await setup({
      provider: 'mock',
      withModelSelection: true,
      hostSelectionEnabled: false,
      parentAgentOptions: { provider: 'alpha', model: 'parent-model' },
    })
    const agent = modelSelectionSetupAgent(ctx)
    const schema = ctx.tools.schemas(agent).find(entry => entry.name === 'subagent')!
    const props = (schema.parameters as { properties?: Record<string, unknown> }).properties ?? {}
    expect(Object.keys(props).sort()).toEqual(['description', 'model', 'name', 'prompt', 'provider', 'reasoning_effort'])
    expect(schema.description).not.toContain('list_subagent_models')
    expect(schema.description).not.toContain('Changing the route can prevent provider-side reuse')
    expect(ctx.tools.get('list_subagent_models', agent)).toBeDefined()

    const result = await callSubagent(ctx, {
      description: 'forced route',
      prompt: 'do it',
      provider: 'alpha',
      model: 'fast-model',
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('is not allowed by the current subagent model selection setting')
    expect(text(result)).toContain('Call `list_subagent_models` to see the routes you may select.')
    expect(result.error?.info).toEqual({ name: 'SubagentError', code: 'MODEL_ROUTE_NOT_ALLOWED' })
  })

  it('omits the discovery hint when list_subagent_models is not visible', async () => {
    const ctx = await setup({ provider: 'mock', modelSelection: true, parentAgentOptions: { provider: 'alpha', model: 'parent-model' } })
    for (const selection of [{ provider: 'alpha', model: 'fast-model' }, { provider: 'alpha' }]) {
      const result = await callSubagent(ctx, { description: 'forced route', prompt: 'do it', ...selection })
      expect(result.isError).toBe(true)
      expect(text(result)).not.toContain('list_subagent_models')
    }
  })

  it('discovers only the parent route without a Session policy and permits its explicit route and effort', async () => {
    const requests: SubagentStartRequest[] = []
    const ctx = await setup({
      provider: 'mock',
      withModelSelection: true,
      hostSelectionEnabled: false,
      parentAgentOptions: parentWithRoute().options,
    }, { onStart: (request) => { requests.push(request) } })
    ctx.llm.registerAdapter(['alpha', 'other-provider'], new MockAdapter([], REASONING))
    const parent = modelSelectionSetupAgent(ctx)
    const discover = (args: unknown) => executeToolFixture(ctx, {
      callId: ToolCallId('default-model-discovery'), name: 'list_subagent_models',
      arguments: args, agent: parent, signal: new AbortController().signal,
    })
    expect(text(await discover({}))).toContain('alpha')
    expect(text(await discover({}))).not.toContain('other-provider')
    expect(text(await discover({ provider: 'alpha' }))).toContain('alpha/parent-model')
    expect(text(await discover({ provider: 'alpha', model: 'parent-model' }))).toContain('low')
    expect((await discover({ provider: 'alpha', model: 'other-model' })).isError).toBe(true)

    const omitted = await callSubagent(ctx, { description: 'inherit', prompt: 'work' })
    expect(omitted.isError, text(omitted)).toBe(false)
    expect(requests[0]?.agentOptions).toBeUndefined()
    const explicit = await callSubagent(ctx, {
      description: 'same route', prompt: 'work', provider: 'alpha', model: 'parent-model',
    })
    expect(explicit.isError, text(explicit)).toBe(false)
    expect(requests[1]?.agentOptions).toEqual({ provider: 'alpha', model: 'parent-model' })
    const effort = await callSubagent(ctx, { description: 'effort', prompt: 'work', provider: 'alpha', model: 'parent-model', reasoning_effort: 'low' })
    expect(effort.isError, text(effort)).toBe(false)
    expect(requests[2]?.agentOptions).toEqual({ provider: 'alpha', model: 'parent-model', reasoningEffort: 'low' })
    const rejected = await callSubagent(ctx, {
      description: 'other route', prompt: 'work', provider: 'alpha', model: 'other-model',
    })
    expect(rejected.isError).toBe(true)
    expect(requests).toHaveLength(3)
  })

  it('rejects enabled model selection when the provider cannot apply Agent options', async () => {
    await expect(setup(
      { provider: 'mock', withModelSelection: true, maxDepth: 'provider-managed' },
      { capabilities: { agentOptions: false } },
    )).rejects.toThrow('provider "mock" does not support child model selection')
  })

  it('selects an unlisted complete route and clears a configured effort when the route changes', async () => {
    const requests: SubagentStartRequest[] = []
    const ctx = await setup({
      provider: 'mock',
      withModelSelection: true,
      agentOptions: {
        provider: 'alpha',
        model: 'configured-model',
        reasoningEffort: ReasoningEffortId('high'),
        maxTokens: 321,
      },
    }, { onStart: (request) => { requests.push(request) } })
    ctx.llm.registerAdapter(['alpha'], new MockAdapter([], REASONING))
    const parent = modelSelectionSetupAgent(ctx)
    ;(parent as { options: Agent['options'] }).options = parentWithRoute().options

    const selected = await callSubagent(ctx, {
      description: 'route work',
      prompt: 'do it',
      provider: 'alpha',
      model: 'unlisted-model',
    })
    expect(selected.isError).toBe(false)
    expect(requests[0]?.agentOptions).toEqual({
      provider: 'alpha',
      model: 'unlisted-model',
      maxTokens: 321,
    })

    const effort = await callSubagent(ctx, {
      description: 'same route effort',
      prompt: 'do it',
      provider: 'alpha',
      model: 'configured-model',
      reasoning_effort: 'low',
    })
    expect(effort.isError).toBe(false)
    expect(requests[1]?.agentOptions).toEqual({
      provider: 'alpha',
      model: 'configured-model',
      reasoningEffort: 'low',
      maxTokens: 321,
    })
  })

  it.each([
    {},
    { provider: 'alpha' },
    { model: 'parent-model' },
  ])('rejects reasoning effort without a complete explicit route: %j', async (route) => {
    const start = vi.fn()
    const ctx = await setup({
      provider: 'mock', withModelSelection: true, parentAgentOptions: parentWithRoute().options,
    }, { onStart: start })
    const lookup = vi.spyOn(ctx.llm, 'preflightCall')
    const result = await callSubagent(ctx, {
      description: 'effort work', prompt: 'do it', reasoning_effort: 'low', ...route,
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('`provider` and `model`')
    expect(lookup).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it.each(['parent', 'configured', 'different-configured'] as const)(
    'uses model-default effort for an explicit parent route despite %s effort', async (source) => {
      const requests: SubagentStartRequest[] = []
      const ctx = await setup({
        provider: 'mock',
        withModelSelection: true,
        parentAgentOptions: parentWithRoute().options,
        ...source === 'parent' ? {} : {
          agentOptions: {
            provider: 'alpha',
            model: source === 'configured' ? 'parent-model' : 'configured-model',
            reasoningEffort: ReasoningEffortId('high'),
          },
        },
      }, { onStart: (request) => { requests.push(request) } })
      ctx.llm.registerAdapter(['alpha'], new MockAdapter([], {
        ...REASONING, defaultEffort: ReasoningEffortId('low'),
      }))
      const resolve = vi.spyOn(ctx.llm, 'preflightCall')
      const result = await callSubagent(ctx, {
        description: 'same route work', prompt: 'do it', provider: 'alpha', model: 'parent-model',
      })
      expect(result.isError, text(result)).toBe(false)
      expect(resolve).toHaveBeenCalledWith({ provider: 'alpha', model: 'parent-model' }, expect.any(AbortSignal))
      const requested = requests[0]!.agentOptions
      expect(requested).toEqual({ provider: 'alpha', model: 'parent-model' })
      const child = resolveChildAgentOptions(modelSelectionSetupAgent(ctx), requested, 1)
      expect(child.reasoningEffort).toBeUndefined()
      expect(await ctx.llm.resolveCallConfig({
        provider: 'alpha', model: 'parent-model',
        ...child.reasoningEffort === undefined ? {} : { reasoningEffort: child.reasoningEffort },
      }))
        .toMatchObject({ reasoningEffort: 'low' })
    },
  )

  it.each([undefined, 'parent-model', 'configured-model'])(
    'preserves configured or inherited selection when all fields are omitted: %s', async (model) => {
      const requests: SubagentStartRequest[] = []
      const ctx = await setup({
        provider: 'mock', withModelSelection: true,
        parentAgentOptions: parentWithRoute().options,
        ...model === undefined ? {} : { agentOptions: { provider: 'alpha', model } },
      }, { onStart: (request) => { requests.push(request) } })
      ctx.llm.registerAdapter(['alpha'], new MockAdapter([], REASONING))
      const result = await callSubagent(ctx, { description: 'default child', prompt: 'work' })
      expect(result.isError, text(result)).toBe(false)
      const child = resolveChildAgentOptions(modelSelectionSetupAgent(ctx), requests[0]!.agentOptions, 1)
      expect(child.model).toBe(model ?? 'parent-model')
      expect(child.reasoningEffort).toBe(model === 'configured-model' ? undefined : 'high')
    },
  )

  it('compares explicit routes with the latest logged parent selection', async () => {
    const requests: SubagentStartRequest[] = []
    const ctx = await setup({
      provider: 'mock',
      withModelSelection: true,
      agentOptions: { reasoningEffort: ReasoningEffortId('high') },
    }, { onStart: (request) => { requests.push(request) } })
    ctx.llm.registerAdapter(['current-provider'], new MockAdapter([], REASONING))
    const parent = modelSelectionSetupAgent(ctx)
    ;(parent as { options: Agent['options'] }).options = {
      provider: 'created-provider', model: 'created-model',
    }
    parent.session.append('request/header', {
      header: { config: { provider: 'current-provider', model: 'current-model' } },
      reason: 'initial',
    })

    const result = await callSubagent(ctx, {
      description: 'same current route',
      prompt: 'do it',
      provider: 'current-provider',
      model: 'current-model',
    })

    expect(result.isError).toBe(false)
    expect(requests[0]?.agentOptions).toEqual({
      provider: 'current-provider',
      model: 'current-model',
    })
  })

  it('rejects an effort without any effective route', async () => {
    const ctx = await setup({ provider: 'mock', withModelSelection: true })
    const result = await callSubagent(ctx, {
      description: 'missing route',
      prompt: 'do it',
      reasoning_effort: 'low',
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('`reasoning_effort` requires both `provider` and `model`')
  })

  it('rejects preflight without an effective provider and model', async () => {
    const ctx = await setup({ provider: 'mock' })
    const settled = vi.fn()
    await expect(preflightChildLlmRoute(ctx.llm, {}, undefined, AbortSignal.abort(), true, settled))
      .rejects.toThrow('without an effective provider and model')
    expect(settled).not.toHaveBeenCalled()
  })

  it.each([
    { provider: 'alpha' },
    { model: 'fast-model' },
  ])('rejects a partial model-facing route before child creation', async (route) => {
    let starts = 0
    const ctx = await setup({ provider: 'mock', withModelSelection: true }, { onStart: () => { starts += 1 } })
    const result = await callSubagent(ctx, { description: 'partial route', prompt: 'do it', ...route })
    expect(result.isError).toBe(true)

    expect(text(result)).toContain('`provider` and `model` must be supplied together.')
    expect(text(result)).toContain('Call `list_subagent_models` to see the routes you may select.')
    expect(result.error?.info).toEqual({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    expect(starts).toBe(0)
  })

  it('treats empty route fields as omitted', async () => {
    const requests: SubagentStartRequest[] = []
    const ctx = await setup({ provider: 'mock', withModelSelection: true }, { onStart: (request) => { requests.push(request) } })
    const result = await callSubagent(ctx, {
      description: 'empty route', prompt: 'do it', provider: '', model: '', reasoning_effort: '',
    })
    expect(result.isError, text(result)).toBe(false)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.agentOptions).toBeUndefined()

    const partial = await callSubagent(ctx, { description: 'empty provider', prompt: 'do it', provider: '', model: 'fast-model' })
    expect(partial.isError).toBe(true)
    expect(text(partial)).toContain('`provider` and `model` must be supplied together')
    expect(requests).toHaveLength(1)
  })

  it('uses the LLM runtime for provider validation and effort normalization before child creation', async () => {
    let starts = 0
    const ctx = await setup({ provider: 'mock', withModelSelection: true }, { onStart: () => { starts += 1 } })
    ctx.llm.registerAdapter(['alpha'], new MockAdapter([], REASONING))

    // An effort the model does not declare is normalized by the core to the
    // model's declared default rather than rejected, so the child starts.
    const normalized = await callSubagent(ctx, {
      description: 'undeclared effort',
      prompt: 'do it',
      provider: 'alpha',
      model: 'fast-model',
      reasoning_effort: 'max',
    })
    expect(normalized.isError).toBe(false)
    expect(starts).toBe(1)
    starts = 0

    const missing = await callSubagent(ctx, {
      description: 'bad provider',
      prompt: 'do it',
      provider: 'missing',
      model: 'fast-model',
    })
    expect(missing.isError).toBe(true)
    expect(text(missing)).toContain('no adapter registered for provider "missing"')
    expect(starts).toBe(0)
  })

  it('rejects adapter-owned authentication failures before child creation', async () => {
    let starts = 0
    const preflighted = vi.fn()
    const ctx = await setup({ provider: 'mock', withModelSelection: true }, { onStart: () => { starts += 1 } })
    ctx.on('subagent/route-preflighted', preflighted)
    ctx.llm.registerAdapter(['alpha'], new class extends MockAdapter {
      override preflight(): Promise<void> {
        return Promise.reject(new Error('missing credential'))
      }
    }([], REASONING))

    const result = await callSubagent(ctx, {
      description: 'unauthenticated route', prompt: 'do it', provider: 'alpha', model: 'fast-model',
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('missing credential')
    expect(starts).toBe(0)
    expect(preflighted).toHaveBeenCalledOnce()
    // Explicit route selection inherits no effort; the adapter default is not
    // misreported as an effort the failed request supplied.
    expect(preflighted.mock.calls[0]?.[1]).toEqual({ provider: 'alpha', model: 'fast-model' })
  })

  it('normalizes a configured effort the exact model cannot take before child creation', async () => {
    let starts = 0
    const ctx = await setup({
      provider: 'mock',
      agentOptions: {
        provider: 'alpha',
        model: 'parent-model',
        reasoningEffort: ReasoningEffortId('high'),
      },
    }, { onStart: () => { starts += 1 } })
    ctx.llm.registerAdapter(['alpha'], new MockAdapter([], {
      efforts: [{ id: ReasoningEffortId('low'), name: 'Low' }],
      defaultEffort: ReasoningEffortId('low'),
    }))

    // The configured 'high' is not declared: the core normalizes it to the
    // model's declared default ('low') instead of failing the request.
    // Child creation accepts only the Agent the registry created, so the
    // parent route rides the live Agent's options the way a logged
    // selection would.
    const parent = modelSelectionSetupAgent(ctx)
    ;(parent as { options: Agent['options'] }).options = parentWithRoute().options
    const result = await callSubagent(
      ctx,
      { description: 'same route', prompt: 'do it' },
      { agent: parent },
    )
    expect(result.isError).toBe(false)
    expect(starts).toBe(1)
  })

  it('validates a configured route before child creation', async () => {
    let starts = 0
    const ctx = await setup({
      provider: 'mock',
      agentOptions: { provider: 'missing', model: 'configured-model' },
    }, { onStart: () => { starts += 1 } })

    const result = await callSubagent(
      ctx,
      { description: 'configured route', prompt: 'do it' },
      { agent: parentWithRoute() },
    )

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('no adapter registered for provider "missing"')
    expect(starts).toBe(0)
  })

  it('rejects selected routes or configured efforts when the LLM service is absent', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await mock.mountScriptedProvider(ctx, { name: 'mock' })
    await ctx.plugin(tool, {
      provider: 'mock',
      agentOptions: {
        provider: 'alpha',
        model: 'fast-model',
        reasoningEffort: ReasoningEffortId('high'),
      },
    })

    const configured = await callSubagent(ctx, { description: 'configured effort', prompt: 'do it' }, { agent: parentWithRoute() })
    expect(configured.isError).toBe(true)
    expect(text(configured)).toContain('`llm` service is unavailable')

  })

  it('preflights provider-owned route defaults before creating the child', async () => {
    const started = vi.fn()
    const ctx = await setup({ provider: 'mock' }, {
      agentRouteDefaults: { provider: 'alpha', model: 'provider-default' },
      onStart: started,
    })
    ctx.llm.registerAdapter(['alpha'], new class extends MockAdapter {
      override preflight(): Promise<void> {
        return Promise.reject(new Error('provider default credential missing'))
      }
    }([], REASONING))

    const result = await callSubagent(ctx, { description: 'provider default route', prompt: 'do it' })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('provider default credential missing')
    expect(started).not.toHaveBeenCalled()
  })

  it('keeps pure inherited routing usable without resolving an LLM route', async () => {
    const started = vi.fn()
    const preflighted = vi.fn()
    const ctx = await setup({ provider: 'mock' }, { onStart: started })
    ctx.on('subagent/route-preflighted', preflighted)
    const adapter = new MockAdapter([])
    const resolve = vi.spyOn(adapter, 'resolveModel')
    ctx.llm.registerAdapter(['alpha'], adapter)

    const result = await callSubagent(ctx, { description: 'inherit route', prompt: 'do it' })
    expect(result.isError).toBe(false)
    expect(started).toHaveBeenCalledOnce()
    expect(resolve).not.toHaveBeenCalled()
    expect(preflighted).not.toHaveBeenCalled()
  })

  it('enforces Session authorization when a fork tool explicitly enables model selection', async () => {
    const requests: SubagentStartRequest[] = []
    const ctx = await setup({ provider: 'mock', withModelSelection: true }, {
      inheritsParentContext: true,
      onStart: (request) => { requests.push(request) },
    })
    ctx.llm.registerAdapter(['alpha'], new MockAdapter([], REASONING))
    const agent = modelSelectionSetupAgent(ctx)
    const schema = ctx.tools.schemas(agent).find(entry => entry.name === 'subagent')!
    expect(schema.description).toContain('inherits this conversation')
    expect(schema.description).not.toContain('list_subagent_models')
    expect(schema.description).toContain('Changing the route can prevent provider-side reuse of the inherited conversation prefix.')

    const allowed = await callSubagent(ctx, {
      description: 'fork work', prompt: 'do it', provider: 'alpha', model: 'fast-model', reasoning_effort: 'low',
    })
    expect(allowed.isError, text(allowed)).toBe(false)
    expect(requests[0]?.agentOptions).toEqual({
      provider: 'alpha', model: 'fast-model', reasoningEffort: ReasoningEffortId('low'),
    })

    const denied = await callSubagent(ctx, {
      description: 'unauthorized route', prompt: 'do it', provider: 'alpha', model: 'denied-model',
    })
    expect(denied.isError).toBe(true)
    expect(text(denied)).toContain('is not allowed by the current subagent model selection setting')
    expect(denied.error?.info).toEqual({ name: 'SubagentError', code: 'MODEL_ROUTE_NOT_ALLOWED' })

    // The fork's LLM service normalizes an undeclared effort onto the model's
    // adapter-owned default instead of rejecting it: the reasoning resolution
    // in `LlmService` falls back when the requested effort is not declared, so
    // this call is admitted with the declared default rather than failing.
    const normalizedEffort = await callSubagent(ctx, {
      description: 'unsupported effort', prompt: 'do it', provider: 'alpha', model: 'fast-model', reasoning_effort: 'invalid',
    })
    expect(normalizedEffort.isError, text(normalizedEffort)).toBe(false)
    expect(requests[1]?.agentOptions).toMatchObject({ provider: 'alpha', model: 'fast-model' })
    expect(requests).toHaveLength(2)
  })

  it('keeps fork model selection unavailable without instance opt-in even with Host authorization', async () => {
    const started = vi.fn()
    const ctx = await setup({ provider: 'mock' }, {
      inheritsParentContext: true,
      onStart: started,
    })
    await ctx.plugin(SubagentModelSelectionConfig, {
      enabled: true, allowedModels: [{ provider: 'alpha', model: 'fast-model' }],
    })
    const agent = modelSelectionSetupAgent(ctx)
    const schema = ctx.tools.schemas(agent).find(entry => entry.name === 'subagent')!
    const props = (schema.parameters as { properties?: Record<string, unknown> }).properties ?? {}
    expect(Object.keys(props).sort()).toEqual(['description', 'name', 'prompt'])
    expect(schema.description).toContain('inherits this conversation')
    expect(schema.description).not.toContain('list_subagent_models')
    expect(ctx.tools.get('list_subagent_models', agent)).toBeUndefined()

    for (const selection of [
      { provider: 'alpha', model: 'fast-model' },
      { reasoning_effort: 'high' },
    ]) {
      const result = await callSubagent(ctx, { description: 'fork work', prompt: 'do it', ...selection })
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('model selection is disabled for this tool instance')
    }
    expect(started).not.toHaveBeenCalled()

    const inherited = await callSubagent(ctx, { description: 'fork work', prompt: 'do it' })
    expect(inherited.isError).toBe(false)
    expect(started).toHaveBeenCalledOnce()
  })

  it('propagates an exact-route resolver failure before child creation', async () => {
    let starts = 0
    const ctx = await setup({ provider: 'mock', withModelSelection: true }, { onStart: () => { starts += 1 } })
    const adapter = new MockAdapter([])
    vi.spyOn(adapter, 'resolveModel').mockRejectedValue(new Error('selected route unavailable'))
    ctx.llm.registerAdapter(['alpha'], adapter)

    const result = await callSubagent(ctx, {
      description: 'route work',
      prompt: 'do it',
      provider: 'alpha',
      model: 'fast-model',
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('selected route unavailable')
    expect(starts).toBe(0)
  })
})
