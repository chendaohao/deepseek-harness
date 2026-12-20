/** Remote form operations over real Cordis profile configuration. */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  remoteErrorOf, remoteMethods,
  type PeerId, type PeerScope, type Principal, type RemoteInvocation,
} from '@deepseek-ai/dsh-typert-protocol'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SettingsController from '../src/index.ts'
import { configurationFixture } from '../../../settings/settings/tests/configuration-fixture.ts'

async function boot() {
  const fixture = await configurationFixture()
  await fixture.ctx.plugin(SettingsController)
  return { ...fixture, controller: fixture.ctx.settingsController }
}

describe('settings Remote', () => {
  it('publishes form operations and the credentials namespace', async () => {
    const { ctx, controller } = await boot()
    expect(controller.typertRemote.namespace).toBe('settings')
    expect(remoteMethods(controller).map(method => method.method)).toEqual([
      'describe', 'update', 'replace', 'mutate', 'openSettingsDocument',
    ])
    expect(ctx.get('credentialsController')).toBeDefined()
  })

  it('publishes the model catalog and login default without a Session controller', async () => {
    const { ctx } = await configurationFixture({ hmr: false })
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SettingsController)
    const models = ctx.modelController
    expect(models.typertRemote.namespace).toBe('models')
    expect(remoteMethods(models).map(method => method.method).sort()).toEqual(['catalog', 'initializeDefaultModel'])
    expect(await models.catalog()).toEqual({
      default: ctx.agentDefaultModel.currentSelection(), groups: [], failures: [], routableProviders: [],
    })
  })

  it('redacts every described layer and applies mutations through the consumer', async () => {
    const { controller, ctx } = await boot()
    const describe = controller.describe()
    expect(describe).toMatchObject({ writable: true, hasDocument: true })
    expect(JSON.stringify(describe)).not.toContain('private')
    const model = describe.namespaces.find(row => row.ns === 'default-model')!
    const saved = await controller.mutate(model.ns, [{ op: 'set', path: ['model'], value: 'next' }], model.revision)
    expect(saved.value).toEqual({ provider: 'test', model: 'next' })
    expect(ctx.agentDefaultModel.currentSelection().model).toBe('next')
    await expect(controller.update(model.ns, { model: 'stale' }, model.revision)).rejects.toMatchObject({ code: 'settings/conflict' })
    await expect(controller.update('first', { count: 0 }, undefined)).rejects.toMatchObject({ code: 'settings/rejected' })
    await expect(controller.update('', {}, undefined)).rejects.toMatchObject({ code: 'gateway/bad-request' })
    await expect(controller.update('missing', {}, undefined)).rejects.toMatchObject({ code: 'settings/rejected' })
    expect((await controller.replace('default-model', {}, undefined)).value).toEqual({ provider: 'test', model: 'original' })
  })

  it('reports an absent Config form service', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const controller = new SettingsController(ctx)
    expect(() => controller.describe()).toThrow('settings service is absent')
    const failure = await controller.update('missing', {}, undefined).catch((error: unknown) => error)
    expect(remoteErrorOf(failure)?.code).toBe('gateway/internal')
  })

  it('opens the profile patch and contains opener failure and cancellation', async () => {
    const { ctx, profile } = await configurationFixture()
    const openTextFile = vi.fn(async (_path: string, _signal: AbortSignal) => {})
    const controller = new SettingsController(ctx, {}, { openTextFile })
    const abort = new AbortController()
    await controller.openSettingsDocument(abort.signal)
    expect(openTextFile).toHaveBeenCalledWith(profile.patchPath, abort.signal)
    openTextFile.mockRejectedValueOnce(new Error('no editor'))
    await expect(controller.openSettingsDocument(abort.signal)).rejects.toMatchObject({ code: 'gateway/internal' })
    abort.abort()
    await expect(controller.openSettingsDocument(abort.signal)).rejects.toMatchObject({ code: 'gateway/cancelled' })
  })

  it('does not open a patch cancelled while preparation is pending', async () => {
    const { ctx } = await configurationFixture()
    const prepared = Promise.withResolvers<string>()
    vi.spyOn(ctx.settings, 'prepareDocument').mockReturnValue(prepared.promise)
    const openTextFile = vi.fn(async (_path: string, _signal: AbortSignal) => {})
    const controller = new SettingsController(ctx, {}, { openTextFile })
    const abort = new AbortController()
    const opening = controller.openSettingsDocument(abort.signal)
    abort.abort()
    prepared.resolve('/tmp/cordis.patch.yml')
    await expect(opening).rejects.toMatchObject({ code: 'gateway/cancelled' })
    expect(openTextFile).not.toHaveBeenCalled()
  })

})

it('omits absent optional descriptor fields and contains primitive write failures', async () => {
  const { ctx, controller } = await boot()
  vi.spyOn(ctx.settings, 'describe').mockReturnValue([{ ns: 'first' as never, schema: {}, value: {}, autoGenerate: true, applies: 'live', revision: 0 }])
  expect(controller.describe().namespaces[0]).toEqual({ ns: 'first', schema: {}, value: {}, autoGenerate: true, applies: 'live', revision: 0, secrets: [] })
  vi.spyOn(ctx.settings, 'update').mockRejectedValueOnce('storage unavailable')
  await expect(controller.update('first', {}, undefined)).rejects.toMatchObject({ code: 'settings/rejected' })
})

it('reports a form removed after its write committed', async () => {
  const { ctx, controller } = await boot()
  const entry = ctx.configEditor.entries().find(row => row.options.id === 'first')!
  vi.spyOn(ctx.settings, 'update').mockImplementation(async () => { entry.parent.remove(entry.options.id) })
  await expect(controller.update('first', {}, undefined)).rejects.toMatchObject({ code: 'gateway/internal' })
})

it('classifies document preparation failures and cancellation during opening', async () => {
  const { ctx } = await configurationFixture({ hmr: false })
  let abort = new AbortController()
  const controller = new SettingsController(ctx, {}, { openTextFile: async () => {
    abort.abort(); throw new Error('opening cancelled')
  } })
  const prepare = vi.spyOn(ctx.settings, 'prepareDocument')
  prepare.mockRejectedValueOnce(new Error('unreadable profile'))
  await expect(controller.openSettingsDocument(abort.signal)).rejects.toMatchObject({ code: 'gateway/internal' })
  prepare.mockImplementationOnce(async () => { abort.abort(); throw new Error('preparation cancelled') })
  await expect(controller.openSettingsDocument(abort.signal)).rejects.toMatchObject({ code: 'gateway/cancelled' })
  abort = new AbortController()
  await expect(controller.openSettingsDocument(abort.signal)).rejects.toMatchObject({ code: 'gateway/cancelled' })
})

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    /** Test-only remote device caller for the forwarded-write fence. */
    'test-remote-device': { readonly kind: 'test-remote-device' }
  }
}

const REMOTE_DEVICE: Principal = { kind: 'test-remote-device' }

/** The invocation a Gateway binds while dispatching one Remote call from `principal`. */
function invocationOf(ctx: Context, principal: Principal, namespace: string, method: string): RemoteInvocation {
  const peer: PeerScope = {
    id: 'fence-peer' as PeerId,
    ctx,
    principal,
    interactions: 'answer',
    signal: new AbortController().signal,
    dispose: async () => {},
  }
  return {
    request: { namespace, method, args: {} },
    service: namespace,
    peer,
    signal: new AbortController().signal,
    uplink: <In>(): AsyncIterable<In> => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
  }
}

describe('the forwarded-write fence on settings writes', () => {
  it('reports writable false and refuses every write for a remote device caller', async () => {
    const { ctx, controller } = await boot()
    const forwarded = ctx.extend({ invocation: invocationOf(ctx, REMOTE_DEVICE, 'settings', 'update') }).settingsController
    expect(forwarded.describe().writable).toBe(false)
    expect(controller.describe().writable).toBe(true)
    for (const call of [
      () => forwarded.update('first', { count: 3 }, undefined),
      () => forwarded.replace('first', { ordinary: 'fixed', count: 3 }, undefined),
      () => forwarded.mutate('first', [], undefined),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: 'settings/forwarded-write-disabled' })
    }
  })

  it('lets forwarded writes through once forwardedWrite is on', async () => {
    const fixture = await configurationFixture()
    await fixture.ctx.plugin(SettingsController, { forwardedWrite: true })
    const forwarded = fixture.ctx.extend({ invocation: invocationOf(fixture.ctx, REMOTE_DEVICE, 'settings', 'update') }).settingsController
    expect(forwarded.describe().writable).toBe(true)
    const written = await forwarded.update('first', { count: 3 }, undefined)
    expect(written.value).toMatchObject({ count: 3 })
  })
})
