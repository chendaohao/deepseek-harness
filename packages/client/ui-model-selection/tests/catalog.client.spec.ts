import type { ModelCatalog } from '@deepseek-ai/dsh-api-remotes/client'
import { RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { ModelCatalogDirectory } from '../src/client/catalog.ts'

const REASONING = {
  efforts: [{ id: 'high', name: 'High' }],
  defaultEffort: 'high',
}

const catalog = (model: string): ModelCatalog => ({
  default: { provider: 'fixture', model },
  routableProviders: ['fixture'],
  groups: [{ id: 'fixture', name: 'Fixture', models: [{ id: model, name: model, reasoning: REASONING }] }],
  failures: [],
})

function directory(models: (signal?: AbortSignal) => Promise<unknown>): ModelCatalogDirectory {
  // The providing plugin's context, scripted down to the one method it calls.
  return new ModelCatalogDirectory({ remote: { session: { modelCatalog: models } } } as never)
}

describe('ModelCatalogDirectory', () => {
  it('shares one failing request, exposes the RPC error, and permits a retry', async () => {
    const models = vi.fn()
      .mockResolvedValueOnce({
        ok: false, error: new RemoteError('gateway/internal', 'catalog offline', {}),
      })
      .mockResolvedValueOnce({ ok: true, value: catalog('recovered') })
    const subject = directory(models)

    const first = subject.load()
    expect(subject.load()).toBe(first)
    await expect(first).rejects.toThrow('gateway/internal: catalog offline')
    expect(subject.store.getSnapshot()).toMatchObject({ status: 'error', error: 'gateway/internal: catalog offline' })
    await expect(subject.load()).resolves.toEqual(catalog('recovered'))
    expect(models).toHaveBeenCalledTimes(2)
    expect(models.mock.calls[0]?.[0]).toBeInstanceOf(AbortSignal)
    expect(models.mock.calls[1]?.[0]).toBeInstanceOf(AbortSignal)
  })

  it.each(['refresh', 'resetGeneration'] as const)('%s aborts the old RPC, singleflights its replacement, and rejects stale publication', async (action) => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    onTestFinished(() => { info.mockRestore() })
    const initial = Promise.withResolvers<unknown>()
    const staleResponse = Promise.withResolvers<unknown>()
    const freshResponse = Promise.withResolvers<unknown>()
    const models = vi.fn()
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(staleResponse.promise)
      .mockReturnValueOnce(freshResponse.promise)
    const subject = directory(models)
    const first = subject.load()
    initial.resolve({ ok: true, value: catalog('old') })
    await first

    subject[action]()
    const stale = subject.load()
    const abortedSignal = models.mock.calls[1]?.[0] as AbortSignal
    expect(abortedSignal.aborted).toBe(false)
    subject[action]()
    const fresh = subject.load()

    expect(subject.load()).toBe(fresh)
    expect(models).toHaveBeenCalledTimes(3)
    expect(abortedSignal.aborted).toBe(true)
    expect(subject.store.getSnapshot()).toEqual({ value: catalog('old'), status: 'loading', error: null })
    freshResponse.resolve({ ok: true, value: catalog('fresh') })
    await expect(fresh).resolves.toEqual(catalog('fresh'))
    expect(subject.store.getSnapshot()).toEqual({ value: catalog('fresh'), status: 'ready', error: null })
    staleResponse.resolve({ ok: true, value: catalog('stale') })
    await expect(stale).resolves.toEqual(catalog('stale'))
    expect(subject.store.getSnapshot()).toEqual({ value: catalog('fresh'), status: 'ready', error: null })
    const rows = info.mock.calls.map(([row]) => String(row)).filter(row => row.includes('phase=catalog'))
    expect(rows.filter(row => row.includes('outcome=ok')).length).toBeGreaterThanOrEqual(2)
    expect(rows.some(row => row.includes('outcome=cancelled'))).toBe(true)
  })

  it('does not publish an aborted request failure as the replacement generation error', async () => {
    const staleResponse = Promise.withResolvers<unknown>()
    const freshResponse = Promise.withResolvers<unknown>()
    const models = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: catalog('old') })
      .mockReturnValueOnce(staleResponse.promise)
      .mockReturnValueOnce(freshResponse.promise)
    const subject = directory(models)
    await subject.load()

    subject.refresh()
    const stale = subject.load()
    subject.resetGeneration()
    const fresh = subject.load()
    freshResponse.resolve({ ok: true, value: catalog('fresh') })
    await expect(fresh).resolves.toEqual(catalog('fresh'))
    staleResponse.reject(new Error('stale failure'))

    await expect(stale).rejects.toThrow('stale failure')
    expect(subject.store.getSnapshot()).toEqual({ value: catalog('fresh'), status: 'ready', error: null })
  })

  it('retains the last catalog and reasoning after refresh and Host-reset failures', async () => {
    const models = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: catalog('old') })
      .mockRejectedValueOnce(new Error('refresh failed'))
      .mockRejectedValueOnce(new Error('reset failed'))
    const subject = directory(models)
    await subject.load()

    subject.refresh()
    await expect(subject.load()).rejects.toThrow('refresh failed')
    expect(subject.store.getSnapshot()).toEqual({
      value: catalog('old'), status: 'error', error: 'refresh failed',
    })
    expect(subject.reasoningFor({ provider: 'fixture', model: 'old' })).toEqual(REASONING)

    subject.resetGeneration()
    await expect(subject.load()).rejects.toThrow('reset failed')
    expect(subject.store.getSnapshot()).toEqual({
      value: catalog('old'), status: 'error', error: 'reset failed',
    })
    expect(subject.reasoningFor({ provider: 'fixture', model: 'old' })).toEqual(REASONING)
  })
})
