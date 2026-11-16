/** One Host-generation model catalog shared by every Session selector. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ModelCatalog, ModelSelection, ModelProviderGroup } from '@deepseek-ai/dsh-api-remotes/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'

/** Observable lifecycle of the shared model catalog. */
export interface ModelCatalogState {
  /** Last successfully loaded catalog, retained while its replacement loads or fails. */
  value: ModelCatalog | null
  status: 'idle' | 'loading' | 'ready' | 'error'
  error: string | null
}

/** Shares one cancellable catalog request per generation and retains the last usable value. */
export class ModelCatalogDirectory {
  /** Current shared catalog value and load lifecycle. */
  readonly store: SnapshotStore<ModelCatalogState> = createSnapshotStore({
    value: null,
    status: 'idle',
    error: null,
  })

  private readonly reasoning = new Map<string, ModelProviderGroup['models'][number]['reasoning']>()

  /**
   * Read the last advertised reasoning metadata, including unavailable models
   * and models whose replacement catalog is still loading or failed.
   * @param selection - provider and model whose effort is displayed.
   * @returns reasoning metadata observed in a loaded catalog.
   */
  reasoningFor(selection: ModelSelection): ModelProviderGroup['models'][number]['reasoning'] {
    return this.reasoning.get(JSON.stringify([selection.provider, selection.model]))
  }

  private generation = 0
  private inflight: {
    readonly controller: AbortController
    readonly promise: Promise<ModelCatalog>
  } | undefined

  /**
   * @param ctx - the providing plugin's context, whose `remote.session`
   * namespace carries the Host-generation catalog.
   */
  constructor(private readonly ctx: ClientContext) {}

  /**
   * Start or join the current generation's one in-flight load. A superseded
   * caller still receives its own RPC settlement, but only the current
   * generation may publish a value or error.
   * @returns the requested global catalog.
   */
  load(): Promise<ModelCatalog> {
    const state = this.store.getSnapshot()
    if (state.status === 'ready' && state.value !== null) return Promise.resolve(state.value)
    if (this.inflight !== undefined) return this.inflight.promise
    const generation = this.generation
    const controller = new AbortController()
    const startedAt = performance.now()
    let outcome: 'ok' | 'error' = 'error'
    this.store.update((draft) => {
      draft.status = 'loading'
      draft.error = null
    })
    const operation = this.ctx.remote.session.modelCatalog(controller.signal).then((response) => {
      if (!response.ok) {
        throw new Error(`${response.error.code}: ${response.error.message}`)
      }
      if (generation === this.generation) {
        for (const group of response.value.groups) {
          for (const model of group.models) {
            this.reasoning.set(JSON.stringify([group.id, model.id]), model.reasoning)
          }
        }
        this.store.set({ value: response.value, status: 'ready', error: null })
        outcome = 'ok'
      }
      return response.value
    }).catch((error: unknown) => {
      if (generation === this.generation && !controller.signal.aborted) {
        this.store.update((draft) => {
          draft.status = 'error'
          draft.error = error instanceof Error ? error.message : String(error)
        })
      }
      throw error
    }).finally(() => {
      const finalOutcome = generation !== this.generation || controller.signal.aborted ? 'cancelled' : outcome
      const durationMs = Math.round(performance.now() - startedAt)
      console.info(`[recovery-timing] phase=catalog outcome=${finalOutcome} durationMs=${String(durationMs)}`)
      if (generation === this.generation && this.inflight?.promise === operation) this.inflight = undefined
    })
    this.inflight = { controller, promise: operation }
    return operation
  }

  /** Abort the current request and retain the last value for the replacement generation. */
  private invalidate(): void {
    this.generation += 1
    const previous = this.inflight
    this.inflight = undefined
    previous?.controller.abort()
    this.store.set({ value: this.store.getSnapshot().value, status: 'idle', error: null })
  }

  /** Abort any older request and reload without hiding the last usable catalog or reasoning. */
  refresh(): void {
    this.invalidate()
    void this.load().catch(() => { /* the selector exposes the shared error */ })
  }

  /** Abort the previous Host generation and load its replacement without hiding retained values. */
  resetGeneration(): void {
    this.invalidate()
    void this.load().catch(() => { /* the selector exposes the shared error */ })
  }
}
