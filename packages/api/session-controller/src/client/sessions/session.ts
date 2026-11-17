// Sessions remain resident after creation so their open Remote sources keep running off-screen.

import type { Context } from '@deepseek-ai/cordis'
import type { InboxState, InboxTarget } from '@deepseek-ai/dsh-agent/types'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import type { MessageId } from '@deepseek-ai/dsh-llm/types'
import type { UserMessage } from '@deepseek-ai/dsh-llm/types'
import { SessionLogOffset, SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import { isDurableEntry, tailPageStart } from './buffered-pages.ts'
import { SessionEventStream } from '../transport.ts'
import type { SessionJournalChange } from '../transport.ts'
import type {
  PromptContentPart,
  QueueAction,
  SessionAddress,
  SessionAssistantStreamBaseline,
  SessionAssistantStreamFrame,
  SessionProjectionBaseline,
  SessionRequestId,
} from '../../types.ts'
import type {
  BeginSubmissionInput, PendingSubmissionRetirement, SessionFace, SubmissionHandle,
} from '../contract/session.ts'
import type {
  OpenState, PendingSubmission, PromptError, SessionSnapshot,
} from '../contract/snapshot.ts'
import { MutableSessionEventSource } from '../contract/events.ts'
import type { ClientResult } from '../contract/result.ts'
import { transportResult } from '../contract/result.ts'
import type {
  SessionEventLike, SessionEventLikeEntry, SessionLiveEventEntry,
} from '../contract/events.ts'
import { Notifier } from './notifier.ts'
import { isRemoteFailure, streamRetryDelay } from '@deepseek-ai/dsh-api-gateway/client'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { RemoteFailure, RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionRemotes } from './remotes.ts'
import { ProjectionValueStore } from './projection-store.ts'
import type { ProjectionsBaseline } from './projection-store.ts'
import { resolvedClientTimeZone } from '../time-zone.ts'
import {
  ClientAssistantStream,
  type ClientAssistantStreamResult,
} from './assistant-stream.ts'

function projectionsBaseline(value: SessionProjectionBaseline): ProjectionsBaseline {
  return {
    ...value,
    asOfSeq: value.asOfSeq === -1 ? -1 : SessionSeq(value.asOfSeq),
  }
}

/** Minimum message count for ordinary history windows. */
export const PAGE_MESSAGES = 50

const HISTORY_PAGE_OPTIONS = { maxMessages: 500, turnWindow: { minMessages: PAGE_MESSAGES, minTurns: 2 } }

/** Minimum messages per page while a turn jump loops backwards. */
export const JUMP_PAGE_MESSAGES = 200

const JUMP_PAGE_OPTIONS = {
  ...HISTORY_PAGE_OPTIONS,
  turnWindow: { ...HISTORY_PAGE_OPTIONS.turnWindow, minMessages: JUMP_PAGE_MESSAGES },
}

/**
 * Terminal stream failures this client layer absorbs by rebuilding its window.
 *
 * These name a transport or journal condition — retries that outlived the
 * carrier, a journal whose cursor chain broke, a follow buffer that overflowed —
 * so a fresh opening is exactly the repair. A Host-named business verdict (a
 * missing, archived, or refused Session) is absent here on purpose: reopening
 * would only repeat it.
 */
const RETRYABLE_STREAM_CODES: ReadonlySet<string> = new Set([
  'gateway/internal',
  'gateway/cancelled',
  'session/stream-overflow',
])

interface PendingHistory {
  beforeSeq: SessionLogOffset
  hasMore: boolean
  readonly pages: (readonly SessionEventLikeEntry[])[]
}

interface OlderHistoryRequest {
  readonly generation: number
  readonly beforeSeq: SessionLogOffset
  page: { readonly entries: readonly SessionEventLikeEntry[]; readonly hasMore: boolean } | null
  invalidated: boolean
  recovering: boolean
  consuming: boolean
  promise?: Promise<void>
}

/** Manager-owned observers of a Session object's local state edges. */
export interface SessionOptions {
  /** Catalog-discovered address selecting non-activating subagent transport. */
  address?: SubagentAddress
  /**
   * Publish each accepted prompt to the Manager, including after this Session
   * object is replaced. Acceptance converts display state, but does not
   * establish that a turn started or reached durable history.
   */
  onEngaged?(session: Session): void
  /**
   * Manager-owned projection value store to adopt (frames route through the
   * manager and values outlive instantiation); omitted, the Session owns a
   * private store (bare object-layer construction).
   */
  projections?: ProjectionValueStore
  /**
   * Override the wait before one automatic reopen after a terminal stream
   * failure. Receives the computed backoff and returns the delay actually
   * scheduled; a bare construction that must not start a real timer passes
   * `() => 0` after the failures are settled.
   */
  recoveryDelayMs?(computed: number): number
}

/**
 * Owns a session's event window, lifecycle state, and observable
 * snapshot. React bindings remain outside this data layer. Features see only
 * the {@link SessionFace} slice (ISession verbs + the snapshot source); the
 * remaining public members are Session Controller internals.
 */
export class Session implements SessionFace {
  // ---- Window and derived state (all private; the snapshot is the only read API) ----
  private baseSeq = SessionLogOffset(0)
  private hasMore = false
  private historyWasPartial = false
  private openState: OpenState = 'cold'
  private openError: RemoteFailure | null = null
  private openPromise: Promise<void> | null = null
  /** Bumped by stream replacement to invalidate an in-flight doOpen. Stale
   *  passes drop all writes once the generation moves on. */
  private openGeneration = 0
  /** Pending automatic reopen after a terminal stream failure; null when none is scheduled. */
  private openRecoveryTimer: ReturnType<typeof setTimeout> | null = null
  /** Reopen attempts since the last successful opening; drives the recovery cadence. */
  private openRecoveryAttempt = 0
  private get loadingOlder(): boolean { return this.historyLoadStatus === 'loading' }
  private historyLoadStatus: SessionSnapshot['historyLoadStatus'] = 'idle'
  private olderRequest: OlderHistoryRequest | null = null
  /** Shared low-water target of the running jump loop; null when no jump is paging. */
  private jumpTargetSeq: SessionSeq | null = null
  /** The running jump loop's completion, shared by retargeting callers. */
  private jumpPromise: Promise<void> | null = null
  private pendingHistory: PendingHistory | null = null
  private readonly stopObservingInbox: () => void
  private readonly assistantStream = new ClientAssistantStream()
  private running = false
  private address: SubagentAddress | undefined
  /**
   * Sticky send marker, private input of the composerPhase derivation: set
   * when the Host accepts a prompt, never reset — the blank → engaging edge of
   * the phase machine (see ComposerPhase).
   */
  private promptAttempted = false
  /** A first accepted prompt stays in the engaging phase until its turn is observable. */
  private firstPromptPendingTurn = false
  /** New Session display state; unknown bare sessions begin conservatively blank. */
  private blankBit = true
  private removed = false
  private promptError: PromptError | null = null
  private lastAgentError: string | null = null
  /** Local submission echoes, insertion-ordered, including those the Host has not accepted yet. */
  private pendingSubmissions: readonly PendingSubmission[] = []
  /** The accepted echoes, published as SessionSnapshot.pendingSubmissions; rebuilt when one is accepted or removed. */
  private acceptedSubmissions: readonly PendingSubmission[] = []
  /** Per-echo settlement state; `retiring` latches the first observation so a
   *  Inbox projection and its durable event cannot both retire one echo. */
  private readonly submissionSettlements = new Map<SessionRequestId, {
    readonly placement: PendingSubmission['placement']
    /** Latest received Inbox position; null means removed from that queue. */
    receipt?: {
      readonly target: InboxTarget
      readonly seq: number
      readonly index: number | null
      readonly attachments: readonly (ImageAttachmentRef | FileAttachmentRef)[]
    }
    /** Durable admission may precede the Inbox projection acknowledging its claim. */
    admitted?: readonly (ImageAttachmentRef | FileAttachmentRef)[]
    /** Whether the Host accepted the prompt; the echo is published only from then on. */
    accepted: boolean
    readonly onAccept?: (() => void) | undefined
    readonly onRetire?: ((retirement: PendingSubmissionRetirement) => void) | undefined
    retiring: boolean
  }>()
  /** Owns the addressed page/follow lifecycle while this Session is open. */
  private events: SessionEventStream | undefined

  /**
   * Per-session projection value store (push model; see the session-projection
   * subsystem page, docs/subsystems/session-projection.md): finished whole
   * values computed on the Host, seeded by the tail page's
   * projections block and updated by Session Controller control frames;
   * Host-sequenced writes merge under higher-seq-wins and cached list blocks
   * yield to them (projection-store.ts). Keys are read via `projections.faceOf(key)`
   * (the useProjection resolution face); the conversation snapshot never
   * carries projection values, and no client-side domain folding exists.
   * Manager-owned when constructed through SessionManager (frames route and
   * the store outlives instantiation, the title-snapshot precedent); a bare
   * construction gets a private store.
   */
  readonly projections: ProjectionValueStore

  /** Contiguous history and live tail consumed by Conversation assembly. */
  readonly eventSource = new MutableSessionEventSource()
  private snapshotCache: SessionSnapshot
  private readonly notifier: Notifier
  /**
   * Agent-scoped cordis context, bound once by ClientSessions when it
   * mints the scope (the client mirror of the host Agent's loopCtx). The
   * Session dispatches its own scoped events through it; undefined means
   * unbound (bare object-layer construction) or already pruned — both skip
   * dispatch-dependent behavior rather than fail.
   */
  private actx: Context | undefined

  /**
   * @param sessionId - Host session identity (client sessions are always Host-born).
   * @param remote - generated Remote namespaces this session calls.
   * @param options - optional manager-owned state observers.
   */
  constructor(
    readonly sessionId: SessionId,
    private readonly remote: SessionRemotes,
    private readonly options: SessionOptions = {},
  ) {
    this.projections = options.projections ?? new ProjectionValueStore()
    this.address = options.address
    this.notifier = new Notifier(() => {
      this.snapshotCache = this.buildSnapshot()
    })
    this.snapshotCache = this.buildSnapshot()
    this.stopObservingInbox = this.projections.faceOf('inbox').subscribe(() => {
      this.observeSubmissionInbox()
    })
  }

  /**
   * Bind the Agent-scoped context minted by ClientSessions (single write;
   * a second bind is a wiring error and throws). Direction stays one-way at
   * this binding boundary: consumers still reach the Session via `sessions.sessionOf`,
   * while the Session holds its own dispatch point (host Agent.loopCtx
   * mirror).
   * @param actx - the agent's scoped context.
   */
  bindScope(actx: Context): void {
    if (this.actx !== undefined) throw new Error(`session ${this.sessionId} already has a bound scope`)
    this.actx = actx
  }

  /** Release the bound scope at prune time (a later rebind accompanies a freshly minted scope). */
  unbindScope(): void {
    this.actx = undefined
  }

  // ---- Operations ----

  /**
   * Register one local submission echo (see the ISession declaration). The
   * echo reconciles against Host events from now on, but it enters the
   * snapshot only once the prompt receipt or an Inbox row carrying its
   * request id shows that the Host accepted it.
   * @param input - echo content and the optional settlement callback.
   * @returns the minted identity for {@link prompt} plus the pre-prompt abandon path.
   */
  beginSubmission(input: BeginSubmissionInput): SubmissionHandle {
    const requestId = randomUUID() as SessionRequestId
    const placement = this.running ? input.mode === 'steer' ? 'steering' : 'queued' : 'transcript'
    this.pendingSubmissions = [...this.pendingSubmissions, {
      requestId,
      placement,
      time: Date.now(),
      text: input.text,
      attachments: input.attachments,
    }]
    this.submissionSettlements.set(requestId, {
      placement, accepted: false, onAccept: input.onAccept, onRetire: input.onRetire, retiring: false,
    })
    return { requestId, abandon: () => { this.retireFailedSubmission(requestId) } }
  }

  /**
   * Send (queue/steer passed through 1:1); failures land in the snapshot's
   * promptError. The Host can hold the prompt at its admission stage, so the
   * call can stay open; the echo appears and the blank → engaging edge flips
   * only once the Host accepts the prompt.
   * @param content - text, browser-owned temporary image uploads, and staged-file receipts.
   * @param mode - queue appends after the current turn; steer interrupts it.
   * @param signal - optional caller cancellation for the complete admission round-trip.
   * @param requestId - identity from {@link beginSubmission}; a failed identified prompt retires its echo.
   * @returns the prompt result (also mirrored into promptError on failure).
   */
  async prompt(
    content: PromptContentPart[],
    mode: 'queue' | 'steer',
    signal?: AbortSignal,
    requestId?: SessionRequestId,
  ): Promise<RemoteResult<{ accepted: true }>> {
    this.promptError = null
    this.lastAgentError = null
    // Before the first await, so a turn observed ahead of the receipt clears it.
    const firstPrompt = this.blankBit && !this.firstPromptPendingTurn
    if (firstPrompt) this.firstPromptPendingTurn = true
    let result: RemoteResult<{ accepted: true }>
    if (this.address === undefined) {
      const clientTimeZone = resolvedClientTimeZone()
      result = await this.remote.session.prompt({
        requestId: requestId ?? randomUUID() as SessionRequestId,
        sessionId: this.sessionId,
        mode,
        content,
        clientTimeZone,
      }, signal)
    } else if (content.some(part => part.type === 'file')) {
      result = {
        ok: false,
        error: new RemoteError(
          'subagent/attachment-invalid',
          'subagent continuation does not accept files',
          { reason: 'SUBAGENT_FILE_UNSUPPORTED' },
        ),
      }
    } else {
      // The preceding branch rejects file parts before the narrower subagent
      // wire type is used; this array is not filtered or reordered.
      const routedContent = content as Exclude<PromptContentPart, { readonly type: 'file' }>[]
      const routed = await this.remote.subagents.prompt({
        requestId: requestId ?? randomUUID() as SessionRequestId,
        childSessionId: this.address.childSessionId,
        delivery: mode,
        content: routedContent,
        clientTimeZone: resolvedClientTimeZone(),
      }, signal)
      result = routed.ok ? { ok: true, value: { accepted: true } } : routed
    }
    if (!result.ok) {
      // Rejection must leave a first prompt blank and eligible for workspace reuse.
      if (firstPrompt) this.firstPromptPendingTurn = false
      if (requestId !== undefined) this.retireFailedSubmission(requestId)
      this.promptError = { op: 'send', error: result.error }
      this.notifier.markDirty()
      return result
    }
    this.acceptPrompt(requestId)
    return result
  }

  /**
   * Apply the Host's acceptance of one prompt: publish its echo, move a blank
   * Session to engaging, and tell the submitter. The prompt receipt and an
   * Inbox row carrying the prompt's request id both prove acceptance.
   * Whichever arrives first publishes the echo; a later proof for an echo
   * still pending changes nothing.
   * @param requestId - identity from {@link beginSubmission}; absent for a prompt sent without an echo.
   */
  private acceptPrompt(requestId: SessionRequestId | undefined): void {
    const settlement = requestId === undefined ? undefined : this.submissionSettlements.get(requestId)
    if (settlement?.accepted === true) return
    if (settlement !== undefined) {
      settlement.accepted = true
      this.refreshAcceptedSubmissions()
    }
    this.promptAttempted = true
    this.blankBit = false
    this.notifier.markDirty()
    this.options.onEngaged?.(this)
    settlement?.onAccept?.()
  }

  /**
   * Resolve one stored image into browser-consumable bytes using this Session's gateway permission scope.
   * @param attachment - complete image reference from the folded session log.
   * @returns the supplied reference after storage verification, and decoded bytes.
   */
  async readAttachment(
    attachment: ImageAttachmentRef,
  ): Promise<RemoteResult<{ attachment: ImageAttachmentRef; data: Uint8Array }>> {
    const result = await this.remote.session.attachment({
      sessionId: this.sessionId,
      attachment,
    })
    if (!result.ok) return result
    const binary = atob(result.value.data)
    const data = Uint8Array.from(binary, char => char.charCodeAt(0))
    return { ok: true, value: { attachment: result.value.attachment, data } }
  }

  /** Apply one operation to a still-pending queue occurrence. */
  async updateQueue(itemId: MessageId, action: QueueAction): Promise<RemoteResult<{ accepted: true }>> {
    return this.remote.session.updateQueue({ sessionId: this.sessionId, itemId, action })
  }

  /**
   * Stop the active turn while the Host preserves pending inbox work; failures
   * land in promptError (same error-strip display slot). A subagent address
   * routes through `subagents.interruptByUser`, authorized on the target Session
   * without requiring a live parent Agent.
   * @returns the cancel result.
   */
  async cancel(): Promise<RemoteResult<{ accepted: true }>> {
    const address = this.address
    const result = address !== undefined
      ? await this.remote.subagents.interruptByUser(address.childSessionId)
      : await this.remote.session.cancel({ sessionId: this.sessionId })
    if (!result.ok) {
      this.promptError = { op: 'stop', error: result.error }
      this.notifier.markDirty()
    }
    return result
  }

  /**
   * Rename: contract session.rename 1:1. On success settle the 'title'
   * projection cell from the response's `{title, seq}` under the store's
   * higher-seq-wins rule (the push frame arriving later is a no-op replay),
   * so the list row and any useProjection('title') reader update without
   * waiting for the control-stream projection update.
   * @param title - raw title text (the host normalizes acceptance).
   * @returns the rename result (normalized accepted title + title event seq).
   */
  async rename(title: string): Promise<RemoteResult<{ title: string; seq: SessionSeq }>> {
    const result = await this.remote.session.rename({ sessionId: this.sessionId, title })
    if (!result.ok) return result
    const seq = SessionSeq(result.value.seq)
    this.projections.apply('title', result.value.title, seq)
    return { ok: true, value: { title: result.value.title, seq } }
  }

  /**
   * Pin: contract session.setPin 1:1. On success settle the 'pinned'
   * projection cell from the response's `{pinned, seq}` under the store's
   * higher-seq-wins rule (the push frame arriving later is a no-op replay),
   * so the list row updates without waiting for the control-stream
   * projection update.
   * @param pinned - whether the session should be pinned.
   * @returns the pin result (accepted pin state + pin event seq).
   */
  async setPin(pinned: boolean): Promise<ClientResult<{ pinned: boolean; seq: number }>> {
    try {
      const result = toSessionResult(await this.remote.session.setPin({ sessionId: this.sessionId, pinned }))
      if (result.ok) {
        this.projections.apply('pinned', { pinned: result.value.pinned, pinAt: Date.now() }, SessionSeq(result.value.seq))
      }
      return result
    } catch (error) {
      return transportResult(error)
    }
  }

  /**
   * Execute one slash-command line against this session's agent — pure
   * admission semantics (the host executor durably logs the lifecycle;
   * outcomes render as flow nodes, never as a response echo).
   * @param line - the full command line, leading slash included.
   * @returns the admission result.
   */
  async command(line: string): Promise<RemoteResult<{ matched: boolean }>> {
    const result = await this.remote.commands.execute(this.sessionId, line, [])
    if (!result.ok) return result
    return { ok: true, value: { matched: result.value !== undefined } }
  }

  /** First open: pull the tail page (idempotent — in-flight/already-open returns the existing promise). */
  open(): Promise<void> {
    if (this.openState === 'open') return Promise.resolve()
    if (this.openPromise !== null) return this.openPromise
    const promise = this.doOpen(this.openGeneration).finally(() => {
      // Identity-guarded: a superseded open must not null out the promise resync just started.
      if (this.openPromise === promise) this.openPromise = null
    })
    this.openPromise = promise
    return promise
  }

  /** @inheritdoc */
  async loadOlder(options?: { deferConsumption?: boolean }): Promise<void> {
    const request = this.prepareOlder()
    await request?.promise
    if (request !== null && this.olderRequest === request
      && (!options?.deferConsumption || request.page?.entries.length === 0)) this.consumeOlder()
  }

  private prepareOlder(): OlderHistoryRequest | null {
    if (this.olderRequest !== null) return this.olderRequest
    const events = this.events
    if (this.openState !== 'open' || !this.hasMore || this.loadingOlder || events === undefined) return null
    const request: OlderHistoryRequest = {
      generation: this.openGeneration,
      beforeSeq: this.baseSeq,
      page: null,
      invalidated: false,
      recovering: false,
      consuming: false,
    }
    this.olderRequest = request
    this.historyLoadStatus = 'loading'
    this.notifier.markDirty()
    request.promise = (async () => {
      try {
        await events.prepend({ beforeSeq: request.beforeSeq, ...HISTORY_PAGE_OPTIONS })
        if (this.olderRequest !== request) return
        if (request.invalidated || request.generation !== this.openGeneration || request.beforeSeq !== this.baseSeq) return
        const page = request.page
        const first = page?.entries[0]
        this.historyLoadStatus = page === null || (first === undefined ? page.hasMore : first.event.seq >= request.beforeSeq)
          ? 'error' : 'pendingConsumption'
      } catch (error) {
        if (this.olderRequest !== request) return
        request.page = null
        this.historyLoadStatus = 'error'
        if (!isRemoteFailure(error)) console.error('[session-controller] loadOlder failed:', error)
      } finally {
        if (this.olderRequest === request) {
          if (request.invalidated && this.events === events) {
            // A replacement restores the transport cursor before another page uses the visible window.
            request.recovering = true
            this.historyLoadStatus = 'loading'
            events.restart()
          } else if (this.historyLoadStatus === 'error') this.olderRequest = null
          this.notifier.markDirty()
        }
      }
    })()
    return request
  }

  /** @inheritdoc */
  consumeOlder(): boolean {
    const request = this.olderRequest
    if (request === null || request.consuming || this.historyLoadStatus !== 'pendingConsumption' || request.page === null) return false
    if (this.openState !== 'open' || request.invalidated || request.generation !== this.openGeneration
      || request.beforeSeq !== this.baseSeq) {
      this.clearOlderHistory()
      return false
    }
    const page = request.page
    // Retain the request through synchronous feed notification so subscribers cannot reenter consumption.
    request.consuming = true
    try {
      this.prependWindow(page.entries, page.hasMore)
      return true
    } catch (error) {
      if (this.olderRequest === request) this.historyLoadStatus = 'error'
      throw error
    } finally {
      if (this.olderRequest === request) {
        this.olderRequest = null
        if (this.historyLoadStatus !== 'error') this.historyLoadStatus = 'idle'
      }
      this.notifier.markDirty()
    }
  }

  private clearOlderHistory(): void {
    this.olderRequest = null
    this.historyLoadStatus = this.pendingHistory === null ? 'idle' : 'loading'
    this.notifier.markDirty()
  }

  /** Jump loader: page backwards until the window covers seq (see ISession.loadThrough). */
  loadThrough(seq: SessionSeq): Promise<void> {
    this.consumeOlder()
    if (this.olderRequest !== null) return Promise.resolve()
    if (this.openState !== 'open' || !this.hasMore || this.baseSeq <= seq) return Promise.resolve()
    if (this.jumpPromise !== null) {
      // Retarget the running loop to the lowest requested seq.
      this.jumpTargetSeq = SessionSeq(Math.min(this.jumpTargetSeq ?? seq, seq))
      return this.jumpPromise
    }
    // A plain single-page pull owns the busy flag; the jump does not queue
    // behind it (the caller retries once it settles) and must leave no
    // target behind — only the loop's finally clears that field, and no
    // loop starts here.
    if (this.loadingOlder) return Promise.resolve()
    const events = this.events
    if (events === undefined) return Promise.resolve()
    const pending: PendingHistory = {
      beforeSeq: this.baseSeq,
      hasMore: this.hasMore,
      pages: [],
    }
    this.pendingHistory = pending
    this.jumpTargetSeq = seq
    this.historyLoadStatus = 'loading'
    this.notifier.markDirty()
    // Stale-pass guard (the doOpen pattern): a resync mid-loop replaces the
    // stream generation; this pass then stops instead of paging the new
    // generation toward its old target.
    const generation = this.openGeneration
    this.jumpPromise = (async () => {
      try {
        while (this.jumpTargetSeq !== null && pending.beforeSeq > this.jumpTargetSeq) {
          if (generation !== this.openGeneration) return
          const before = pending.beforeSeq
          await events.prepend({ beforeSeq: before, ...JUMP_PAGE_OPTIONS })
          if (generation !== this.openGeneration || this.pendingHistory !== pending) return
          // No-progress guard: an empty or dropped page that still claims more
          // history must end the loop, not spin it.
          if (pending.beforeSeq >= before) {
            if (pending.hasMore) this.historyLoadStatus = 'error'
            return
          }
          if (!pending.hasMore) return
        }
      } catch (error) {
        if (generation === this.openGeneration && this.pendingHistory === pending) this.historyLoadStatus = 'error'
        if (!isRemoteFailure(error)) {
          console.error('[session-controller] loadThrough failed:', error)
        }
      } finally {
        if (this.pendingHistory === pending) {
          this.jumpTargetSeq = null
          this.jumpPromise = null
          this.pendingHistory = null
          if (this.historyLoadStatus === 'loading') this.historyLoadStatus = 'idle'
          if (generation === this.openGeneration && pending.pages.length > 0) {
            this.prependWindow(pending.pages.reverse().flat(), pending.hasMore)
          }
          this.notifier.markDirty()
        }
      }
    })()
    return this.jumpPromise
  }

  /** Rebuild an opened history source after address replacement.
   *  Invalidates any in-flight open first; projection state belongs to the independently
   *  reconnecting control stream and remains untouched. */
  async resync(): Promise<void> {
    if (this.openState === 'cold') return // never opened: no window to rebuild (doOpen flips to 'loading' synchronously, so cold implies no in-flight open)
    const generation = ++this.openGeneration
    this.cancelOpenRecovery()
    this.openRecoveryAttempt = 0
    this.clearOlderHistory()
    const events = this.events
    this.events = undefined
    await events?.dispose()
    // A disconnect during teardown ends this rebuild; the Session stays cold.
    if (generation !== this.openGeneration) return
    this.openPromise = null
    this.openState = 'cold'
    this.openError = null
    this.baseSeq = SessionLogOffset(0)
    this.notifier.markDirty()
    await this.open()
  }

  // ---- Subscription API (useSyncExternalStore direct wiring) ----

  /**
   * uSES subscription entry.
   * @param listener - change callback.
   * @returns the unsubscribe function.
   */
  subscribe(listener: () => void): () => void {
    return this.notifier.subscribe(listener)
  }

  /**
   * Cached Session snapshot (rebuilt lazily when dirty with no listeners).
   * @returns the cached reference (stable until the next flush).
   */
  getSnapshot(): SessionSnapshot {
    this.notifier.ensureFresh()
    return this.snapshotCache
  }

  // ---- Manager-only entry points (@internal; never called by the UI) ----

  /**
   * Running-bit relay from the host stream (list entry and snapshot stay consistent).
   * @param running - the new running state.
   */
  handleRunning(running: boolean): void {
    // Running converts display state without establishing durable turn history.
    if (running && this.blankBit) {
      this.blankBit = false
      this.notifier.markDirty()
    }
    if (running) this.firstPromptPendingTurn = false
    if (this.running === running) return
    this.running = running
    this.notifier.markDirty()
  }

  /**
   * Install or clear the catalog-discovered transport address. A changed
   * address rebuilds an already-open window through its new history route.
   * @param address - direct parent/child address, or undefined for ordinary transport.
   */
  configureSubagent(address: SubagentAddress | undefined): void {
    const same = this.address?.parentSessionId === address?.parentSessionId
      && this.address?.childSessionId === address?.childSessionId
      && this.address?.mode === address?.mode
    this.address = address
    if (!same && this.openState !== 'cold') void this.resync()
    else this.notifier.markDirty()
  }

  /**
   * Apply the Manager's effective display blank, further reconciled with the
   * current `sessionListMetadata` projection. Local send attempts and current
   * running state prevent re-blanking; an earlier false summary alone does not.
   * The Manager retains acceptance and earlier running observations across
   * Session-object replacement.
   * @param blank - New Session display state after Manager reconciliation.
   */
  handleBlank(blank: boolean): void {
    blank = blank && this.projections.values().sessionListMetadata?.blank !== false
    if (blank === this.blankBit) return
    if (blank && (this.promptAttempted || this.running)) return
    this.blankBit = blank
    this.notifier.markDirty()
  }

  /** `api-session/removed` relay: flag the snapshot while retaining the resident instance. */
  handleRemoved(): void {
    this.removed = true
    this.notifier.markDirty()
  }

  /**
   * `api-session/error` relay: the outlet for live failures with no turn position.
   * @param message - the stringified error.
   */
  handleAgentError(message: string): void {
    this.lastAgentError = message
    this.notifier.markDirty()
  }

  /**
   * Keep only the last page visible and buffer the older entries in the event stream, so paging back returns them
   * without a request. Applies only to an open window longer than one page with no paging in progress.
   */
  bufferOlder(): void {
    // A page that arrived but was not consumed joins the window first, so no remounted view finds it waiting.
    this.consumeOlder()
    const events = this.events
    if (this.openState !== 'open' || events === undefined || this.olderRequest !== null || this.pendingHistory !== null) return
    const { entries } = this.eventSource.getSnapshot()
    const start = tailPageStart(entries, HISTORY_PAGE_OPTIONS.turnWindow)
    const first = entries[start]
    const older = entries.slice(0, start)
    if (first === undefined || older.length === 0 || !older.every(isDurableEntry)) return
    events.bufferOlder(older, first.event.seq, this.hasMore)
    this.baseSeq = SessionLogOffset(first.event.seq)
    this.hasMore = true
    this.historyWasPartial = true
    this.eventSource.replace(entries.slice(start), true)
    this.notifier.markDirty()
  }

  /**
   * Close the event connection and drop the window while keeping the Session object, including pending
   * submission echoes; the next `open()` connects as the first open did.
   * @returns when the Remote iterator has completed teardown.
   */
  async disconnect(): Promise<void> {
    if (this.openState === 'cold') return
    this.openGeneration++
    this.clearOlderHistory()
    const events = this.events
    this.events = undefined
    this.openPromise = null
    this.openState = 'cold'
    this.openError = null
    this.baseSeq = SessionLogOffset(0)
    this.hasMore = false
    this.eventSource.replace([], false)
    this.notifier.markDirty()
    await events?.dispose()
  }

  /**
   * Stop the Session's live Remote source.
   * @returns when the Remote iterator has completed teardown.
   */
  async dispose(): Promise<void> {
    this.stopObservingInbox()
    this.cancelOpenRecovery()
    // Unsettled echoes retire as failed so their owners can restore or
    // release browser resources; admitted echoes keep their observed outcome.
    for (const [requestId, settlement] of [...this.submissionSettlements]) {
      if (settlement.admitted !== undefined) this.scheduleObservedRetirement(requestId, settlement.admitted)
      else this.retireFailedSubmission(requestId)
    }
    this.openGeneration++
    this.clearOlderHistory()
    const events = this.events
    this.events = undefined
    await events?.dispose()
  }

  // ---- Private ----

  /** @param generation - openGeneration at launch; stale passes cannot publish after replacement. */
  private async doOpen(generation: number): Promise<void> {
    this.openState = 'loading'
    this.openError = null
    this.notifier.markDirty()
    const events = new SessionEventStream(this.remote, this.sessionAddress(), {
      publish: (change) => {
        if (generation !== this.openGeneration || this.events !== events) return
        this.acceptEventChange(change)
      },
      assistantCursor: () => this.assistantStream.cursor(),
      failed: (error) => {
        this.failEventStream(events, generation, error)
      },
    })
    this.events = events
    try {
      await events.open(HISTORY_PAGE_OPTIONS)
      if (generation !== this.openGeneration || this.events !== events) return
      this.openState = 'open'
      this.openError = null
      this.openRecoveryAttempt = 0
    } catch (error) {
      if (generation !== this.openGeneration || this.events !== events) return
      if (!isRemoteFailure(error)) throw error
      this.events = undefined
      this.openState = 'error'
      this.openError = error
      void events.dispose()
      // An opening attempt that fails terminally retries like a mid-stream
      // failure does: the page has no other path back to a live window.
      this.scheduleOpenRecovery(error)
    } finally {
      if (generation === this.openGeneration) this.notifier.markDirty()
    }
  }

  /** Apply one contiguous journal update already reconciled by the Remote stream. */
  private acceptEventChange(change: SessionJournalChange): void {
    switch (change.type) {
      case 'replace':
        // A continuation carries only the events after the cursor this client
        // already applied. Installing it as a replacement window would keep the
        // gap and drop everything before it, so the new entries extend the held
        // window instead; the entries are validated contiguous by the journal.
        if (change.page.continued === true) {
          // A continuation carries only durable records: the Host streams
          // exactly the events after the reported cursor. Its Assistant
          // baseline still describes Host state at this opening, so it is
          // adopted exactly as a replacement opening adopts it — unless the
          // Host answered that the attempt this Client renders is not the one
          // it holds, in which case those rows must not survive the opening.
          const replaced = change.page.assistantCursorApplied === 'replaced'
          this.continueWindow(
            change.entries as readonly SessionLiveEventEntry[],
            change.page.projections === undefined ? undefined : projectionsBaseline(change.page.projections),
            change.page.assistantStream,
            replaced,
          )
          return
        }
        this.installWindow(
          change.entries,
          change.hasMore,
          change.page.projections === undefined ? undefined : projectionsBaseline(change.page.projections),
          change.page.assistantStream,
        )
        return
      case 'prepend':
        if (this.olderRequest !== null) {
          this.olderRequest.page = { entries: change.entries, hasMore: change.hasMore }
        } else this.prependWindow(change.entries, change.hasMore)
        return
      case 'append':
        this.publishAssistantEntry(this.assistantStream.acceptDurable(change.entry))
        return
      case 'assistant-stream':
        this.publishAssistantEntry(this.assistantStream.acceptFrame(change.frame))
        return
      case 'assistant-streams':
        this.acceptAssistantBatch(change.frames)
    }
  }

  /**
   * Fold one Host message's consecutive Assistant frames as one publication.
   *
   * The dense chunks of a streamed reply arrive in groups; appending each row
   * on its own would publish a window revision, a feed notification, and a
   * notifier wakeup per row. A frame that ends the transient run — a durable
   * publication, settlement, abandonment, or rebaseline — goes through the
   * single-frame path so its own ordering against the already-accepted rows is
   * preserved.
   * @param frames - consecutive Assistant stream frames from one message.
   */
  private acceptAssistantBatch(frames: readonly SessionAssistantStreamFrame[]): void {
    if (frames.length === 0) return
    const { transients, stop } = this.assistantStream.acceptFrames(frames)
    if (transients.length > 0) {
      this.eventSource.appendMany(transients)
      this.notifier.markDirty()
    }
    this.publishAssistantEntry(stop)
  }

  /**
   * Extend the held window with a continuation's entries.
   *
   * The held durable entries stay authoritative for everything the client
   * already showed, so a reconnect never re-installs a window the user is
   * reading; only the events past the reported cursor are appended. The
   * opening's projection and Assistant metadata describe Host state at this
   * opening rather than a replacement of the window, so they are adopted first —
   * without the Assistant baseline the dense frames that follow a resumed
   * attempt carry indices this client never saw, and every one of them would
   * read as a revision gap.
   *
   * The Host decides whether the attempt this client renders is still the one
   * it holds. When it says so, the held rows are current and only the metadata
   * is owed: streaming resumes at the first chunk after the reconnect, and the
   * attempt's durable settlement carries the complete message, so a prefix
   * dropped during the disconnect reappears there. When it says otherwise — the
   * attempt ended, or a replacement Agent restarted the stream — those rows
   * would describe a stream the Host no longer holds, so they are retired and
   * the opening's own prefix is expanded in their place.
   * @param entries - events after the cursor this client reported, in cursor order.
   * @param projections - projection baseline carried by the opening.
   * @param assistantStream - Assistant stream baseline carried by the opening.
   * @param replaced - whether the Host answered that the attempt this client
   * holds is not the one it would continue.
   */
  private continueWindow(
    entries: readonly SessionLiveEventEntry[],
    projections: ProjectionsBaseline | undefined,
    assistantStream: SessionAssistantStreamBaseline | undefined,
    replaced: boolean,
  ): void {
    if (replaced) {
      this.recoverAssistantStream(entries, projections, assistantStream)
      return
    }
    // The fold is re-seeded over the window this client already holds:
    // that restores its published-seq and cursor accounting, keeps the
    // attempt's transient rows counted so the next chunk lands after them,
    // AND adopts the resumed attempt. The returned rows are the held entries
    // plus that attempt's reconstructed transient rows; the window is
    // deliberately not re-installed with them, because the user is reading it
    // and the durable settlement reconstructs the attempt's text on its own —
    // so the prefix is not expanded at all here.
    this.assistantStream.replace(this.eventSource.getSnapshot().entries, assistantStream, false)
    if (projections !== undefined) this.projections.seed(projections)
    for (const entry of entries) {
      this.publishAssistantEntry(this.assistantStream.acceptDurable(entry))
      if (entry.event.type === 'turn/start') this.firstPromptPendingTurn = false
    }
    this.notifier.markDirty()
  }

  /**
   * Install the Host's own Assistant prefix after it retired this client's attempt.
   *
   * The held rows belong to an attempt the Host no longer holds, so they are
   * dropped before the opening's prefix is expanded: keeping them would render
   * text the Host will never settle, and the rebuilt rows must own fresh
   * positions rather than reuse the retired ones.
   * @param entries - events after the cursor this client reported, in cursor order.
   * @param projections - projection baseline carried by the opening.
   * @param assistantStream - complete Assistant baseline carried by the opening.
   */
  private recoverAssistantStream(
    entries: readonly SessionLiveEventEntry[],
    projections: ProjectionsBaseline | undefined,
    assistantStream: SessionAssistantStreamBaseline | undefined,
  ): void {
    const retired = this.assistantStream.retireAttempt()
    if (retired !== undefined) this.eventSource.settleAssistant(retired)
    // Both the held durable window and the Host's prefix are installed in one
    // publication, so the transcript rebuilds once rather than once per step.
    const visible = this.assistantStream.replace(
      this.eventSource.getSnapshot().entries,
      assistantStream,
      true,
    )
    this.eventSource.replace(visible, this.eventSource.getSnapshot().hasMore)
    if (projections !== undefined) this.projections.seed(projections)
    for (const entry of entries) {
      this.publishAssistantEntry(this.assistantStream.acceptDurable(entry))
      if (entry.event.type === 'turn/start') this.firstPromptPendingTurn = false
    }
    this.notifier.markDirty()
  }

  /** Replace the complete contiguous window and apply page-owned projection metadata. */
  private installWindow(
    entries: readonly SessionEventLikeEntry[],
    hasMore: boolean,
    projections?: ProjectionsBaseline,
    assistantStream?: SessionAssistantStreamBaseline,
  ): void {
    // A durable gap-repair page has no assistant baseline. Clearing transient
    // attempts makes a held notification reopen follow once for an atomic
    // page/baseline pair instead of applying it to an unrelated repair cut.
    const visible = this.assistantStream.replace(entries, assistantStream)
    if (this.olderRequest !== null && this.loadingOlder && !this.olderRequest.recovering) {
      this.olderRequest.invalidated = true
      this.olderRequest.page = null
    } else this.clearOlderHistory()
    this.baseSeq = SessionLogOffset(entries[0]?.event.seq ?? 0)
    this.hasMore = hasMore
    this.historyWasPartial ||= hasMore
    if (this.pendingHistory !== null) {
      this.pendingHistory.beforeSeq = this.baseSeq
      this.pendingHistory.hasMore = hasMore
      this.pendingHistory.pages.length = 0
    }
    if (visible.some(entry => entry.event.type === 'turn/start')) this.firstPromptPendingTurn = false
    if (projections !== undefined) this.projections.seed(projections)
    this.eventSource.replace(visible, hasMore)
    // A new follow baseline replaces confirmed optimistic inputs with Host-owned rows.
    // Receipt-backed inputs are accepted, not failed, even if their history is outside this window.
    if (projections !== undefined) {
      for (const [requestId, { receipt }] of this.submissionSettlements) {
        if (receipt !== undefined && receipt.seq <= projections.asOfSeq) {
          this.scheduleObservedRetirement(requestId, receipt.attachments)
        }
      }
    }
    for (const entry of visible) this.observeSubmissionEvent(entry.event)
    if (projections !== undefined) {
      const inbox = projections.values.inbox as InboxState | undefined
      for (const target of ['next-turn', 'next-step'] as const) {
        this.observeSubmissionInsertions(target, inbox?.[target] ?? [], 0, projections.asOfSeq)
      }
    }
    this.notifier.markDirty()
  }

  private publishAssistantEntry(result: ClientAssistantStreamResult): void {
    if (result?.type === 'rebaseline') {
      const events = this.events
      queueMicrotask(() => {
        if (events !== undefined && this.events === events) events.restart()
      })
      return
    }
    if (result?.type === 'settlement') {
      this.eventSource.settleAssistant(result.attemptId, result.entry)
      this.observeSubmissionEvent(result.entry.event)
      this.notifier.markDirty()
      return
    }
    if (result?.type === 'abandonment') {
      this.eventSource.settleAssistant(result.attemptId)
      this.notifier.markDirty()
      return
    }
    if (result?.type === 'publish') {
      const changed = this.appendLive(result.entry)
      if (result.retireAttemptId !== undefined) this.eventSource.settleAssistant(result.retireAttemptId)
      if (changed || result.retireAttemptId !== undefined) this.notifier.markDirty()
    } else if (result?.type === 'transient') {
      this.eventSource.append(result.entry)
      this.notifier.markDirty()
    }
  }

  /** Prepend one stream-validated history page. */
  private prependWindow(entries: readonly SessionEventLikeEntry[], hasMore: boolean): void {
    if (this.pendingHistory !== null) {
      const pending = this.pendingHistory
      pending.beforeSeq = entries[0] === undefined ? pending.beforeSeq : SessionLogOffset(entries[0].event.seq)
      pending.hasMore = hasMore
      pending.pages.push(entries)
      return
    }
    this.baseSeq = entries[0] === undefined ? this.baseSeq : SessionLogOffset(entries[0].event.seq)
    this.hasMore = hasMore
    this.historyWasPartial ||= hasMore
    this.eventSource.prepend(entries, hasMore)
  }

  /** Append one stream-validated live event. */
  private appendLive(entry: SessionLiveEventEntry): boolean {
    const event = entry.event
    const awaitingFirstTurn = this.firstPromptPendingTurn
    if (event.type === 'turn/start') this.firstPromptPendingTurn = false
    this.eventSource.append(entry)
    // After the feed append: the conversation assembly's animation frame is
    // registered by the feed subscribers above, so the echo-retirement frame
    // scheduled here always runs after the durable node became renderable.
    this.observeSubmissionEvent(event)
    return awaitingFirstTurn !== this.firstPromptPendingTurn
  }

  /** Observe durable acceptance even when insertion and claim share one projection notification. */
  private observeSubmissionEvent(event: SessionEventLike): void {
    if (this.submissionSettlements.size === 0) return
    if (event.type === 'agent/inbox/spliced') {
      const { target, start, removedCount = 0, inserted, outcome } = event.data
      for (const [requestId, settlement] of this.submissionSettlements) {
        const receipt = settlement.receipt
        if (receipt?.target !== target || receipt.index === null || receipt.seq >= event.seq) continue
        const removed = receipt.index >= start && receipt.index < start + removedCount
        if (removed && outcome === 'canceled') this.retireFailedSubmission(requestId)
        else settlement.receipt = {
          ...receipt,
          seq: event.seq,
          index: removed ? null : receipt.index < start ? receipt.index : receipt.index + inserted.length - removedCount,
        }
      }
      this.observeSubmissionInsertions(target, inserted, start, event.seq)
      // A queued echo waits for the inbox projection the queue dock renders, which can arrive after this
      // event; retiring it here would empty the dock for a frame. A claim in the same projection notification
      // still retires it through the durable user message.
      for (const message of inserted) this.observeSubmissionMessage(message, false, false)
      return
    }
    if (event.type === 'request/context' || event.type === 'turn/end') {
      for (const [requestId, settlement] of this.submissionSettlements) {
        if (settlement.admitted === undefined && settlement.receipt?.index === null
          && settlement.receipt.seq < event.seq) this.retireFailedSubmission(requestId)
      }
      return
    }
    if (event.type === 'user/message') this.observeSubmissionMessage(event.data, true)
  }

  private observeSubmissionInsertions(target: InboxTarget, messages: readonly UserMessage[], start: number, seq: number): void {
    for (const [index, message] of messages.entries()) {
      const source = message.source
      if (source.kind !== 'user' || !('rpcId' in source)) continue
      const settlement = this.submissionSettlements.get(source.rpcId)
      if (settlement === undefined || settlement.retiring || (settlement.receipt?.seq ?? -1) > seq) continue
      // Either proof accepts a prompt; an Inbox row can reach the Client before the prompt receipt. Later splices
      // move the recorded position, so a canceled splice that removes the row retires its echo, queued ones
      // included; a queued echo otherwise leaves once the queue dock renders its row or its message is admitted.
      settlement.receipt = { target, seq, index: start + index, attachments: attachmentRefsIn(message.content) }
      this.acceptPrompt(source.rpcId)
    }
  }

  private observeSubmissionMessage(message: UserMessage, admitted: boolean, retireQueued = true): void {
    const source = message.source
    if (source.kind !== 'user' || !('rpcId' in source)) return
    const settlement = this.submissionSettlements.get(source.rpcId)
    if (settlement === undefined || settlement.retiring) return
    if (!admitted) {
      if (settlement.placement === 'queued' && retireQueued) {
        this.scheduleObservedRetirement(source.rpcId, attachmentRefsIn(message.content))
      }
      return
    }
    settlement.admitted = attachmentRefsIn(message.content)
    this.retireAdmittedSubmission(source.rpcId)
  }

  /** Retire admitted Chat identities only after stale Inbox rows can no longer reappear. */
  private retireAdmittedSubmission(requestId: SessionRequestId): void {
    const settlement = this.submissionSettlements.get(requestId)
    if (settlement?.admitted === undefined) return
    const receipt = settlement.receipt
    if (receipt?.index === null
      && (this.projections.seqOf('inbox') ?? -1) < receipt.seq) return
    this.scheduleObservedRetirement(requestId, settlement.admitted)
  }

  /** Inbox acceptance retires queued echoes; its watermark completes admitted Chat handoffs. */
  private observeSubmissionInbox(): void {
    if (this.submissionSettlements.size === 0) return
    const inbox = this.projections.get('inbox') as InboxState | undefined
    if (inbox === undefined) return
    const seq = this.projections.seqOf('inbox')
    for (const target of ['next-turn', 'next-step'] as const) {
      if (seq !== undefined) this.observeSubmissionInsertions(target, inbox[target], 0, seq)
      for (const message of inbox[target]) this.observeSubmissionMessage(message, false)
    }
    for (const requestId of this.submissionSettlements.keys()) this.retireAdmittedSubmission(requestId)
  }

  /**
   * Latch one observed settlement and remove the echo an animation frame
   * later. The delay keeps the echo in the snapshot until the frame in which
   * the durable node (whose assembly frame was registered first) is
   * renderable; the render-time rpcId dedupe hides the one-frame overlap.
   */
  private scheduleObservedRetirement(
    requestId: SessionRequestId,
    attachments: readonly (ImageAttachmentRef | FileAttachmentRef)[],
  ): void {
    const settlement = this.submissionSettlements.get(requestId)
    if (settlement === undefined || settlement.retiring) return
    settlement.retiring = true
    scheduleFrame(() => { this.finishSubmission(requestId, { reason: 'observed', attachments }) })
  }

  /** Remove one unsettled echo immediately (prompt rejection, abort, or disposal). */
  private retireFailedSubmission(requestId: SessionRequestId): void {
    const settlement = this.submissionSettlements.get(requestId)
    if (settlement === undefined || settlement.retiring || settlement.admitted !== undefined) return
    settlement.retiring = true
    this.finishSubmission(requestId, { reason: 'failed' })
  }

  private refreshAcceptedSubmissions(): void {
    this.acceptedSubmissions = this.pendingSubmissions
      .filter(echo => this.submissionSettlements.get(echo.requestId)?.accepted === true)
  }

  /** Single removal point: drop the echo, publish, then notify the owner. */
  private finishSubmission(requestId: SessionRequestId, retirement: PendingSubmissionRetirement): void {
    const settlement = this.submissionSettlements.get(requestId)
    /* v8 ignore next -- retiring latches before every schedule, so one settlement never finishes twice. */
    if (settlement === undefined) return
    this.submissionSettlements.delete(requestId)
    this.pendingSubmissions = this.pendingSubmissions.filter(echo => echo.requestId !== requestId)
    if (settlement.accepted) this.refreshAcceptedSubmissions()
    this.notifier.markDirty()
    settlement.onRetire?.(retirement)
  }

  /**
   * Publish a terminal background failure and schedule one automatic reopen.
   *
   * A terminal failure means the stream cannot be repaired in place, not that
   * the Session is gone: a phone that dropped every carrier generation for a
   * while still holds a durable Session the Host answers for. Leaving
   * `openState` at `'error'` with nothing scheduled is what made a stale page
   * need a manual reload, so the failure stays visible in the snapshot while a
   * reopen is pending and clears when one succeeds.
   * @param events - the stream reporting the failure.
   * @param generation - openGeneration at launch; stale reports are ignored.
   * @param error - the reported failure.
   */
  private failEventStream(events: SessionEventStream, generation: number, error: unknown): void {
    if (generation !== this.openGeneration || this.events !== events) return
    if (!isRemoteFailure(error)) throw error
    this.openGeneration++
    this.clearOlderHistory()
    this.events = undefined
    this.openPromise = null
    this.openState = 'error'
    this.openError = error
    void events.dispose()
    this.scheduleOpenRecovery(error)
    this.notifier.markDirty()
  }

  /**
   * Reopen the event window after a terminal stream failure, backing off while
   * attempts keep failing.
   *
   * Only a failure this client layer owns is retried: a carrier loss that
   * outlived its retries, a journal protocol violation, or a follow buffer that
   * overflowed all describe a window this page can rebuild from a fresh
   * opening. A failure the Host named — a missing, archived, or refused
   * Session — is its verdict on the Session itself, and reopening would only
   * repeat it, so that state stays as it is.
   *
   * The first reopen waits one backoff tier rather than firing immediately, so
   * a persistently failing window cannot become a request loop, and the delay
   * stays at its ceiling afterwards. Disposing the Session cancels the pending
   * reopen, so an unattended Session never retries.
   * @param error - the reported failure, already accepted as a Remote failure.
   */
  private scheduleOpenRecovery(error: RemoteFailure): void {
    if (this.openRecoveryTimer !== null) return
    if (!RETRYABLE_STREAM_CODES.has(error.code)) return
    const attempt = ++this.openRecoveryAttempt
    // attempt 1 is the first retry, and `streamRetryDelay` reserves 0 for the
    // reopen a live carrier implies; a terminal failure has no such evidence.
    const delayMs = this.options.recoveryDelayMs?.(streamRetryDelay(attempt + 1))
      ?? streamRetryDelay(attempt + 1)
    const timer = setTimeout(() => {
      if (this.openRecoveryTimer === timer) this.openRecoveryTimer = null
      void this.open().catch(() => undefined)
    }, delayMs)
    // A pending reopen must not keep a Node process alive; a browser timer id
    // is a number and has nothing to unref.
    const handle = timer as { unref?: () => void }
    handle.unref?.()
    this.openRecoveryTimer = timer
  }

  /** Cancel a pending automatic reopen; the Session will not reopen on its own. */
  private cancelOpenRecovery(): void {
    if (this.openRecoveryTimer === null) return
    clearTimeout(this.openRecoveryTimer)
    this.openRecoveryTimer = null
  }

  private buildSnapshot(): SessionSnapshot {
    const identity = this.projections.values().subagent
    return {
      sessionId: this.sessionId,
      pendingSubmissions: this.acceptedSubmissions,
      running: this.running,
      subagent: this.address === undefined
        ? null
        : {
          address: this.address.mode === 'unknown' && identity != null
            ? { ...this.address, mode: identity.mode }
            : this.address,
        },
      removed: this.removed,
      openState: this.openState,
      openError: this.openError,
      hasMore: this.hasMore,
      historyWasPartial: this.historyWasPartial,
      loadingOlder: this.loadingOlder,
      historyLoadStatus: this.historyLoadStatus,
      promptError: this.promptError,
      blank: this.blankBit,
      lastAgentError: this.lastAgentError,
      promptAttempted: this.promptAttempted,
      // The flag is set before the receipt; the Session leaves blank only once the Host accepted the prompt.
      awaitingFirstTurn: this.firstPromptPendingTurn && !this.blankBit,
    }
  }

  private sessionAddress(): SessionAddress {
    return this.address === undefined
      ? { kind: 'session', sessionId: this.sessionId }
      : { kind: 'subagent', ...this.address }
  }
}

/** Run one callback on the next animation frame, or a macrotask where no frame clock exists. */
function scheduleFrame(fn: () => void): void {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => { fn() })
  else setTimeout(fn, 0)
}

/** Attachment references in one structurally-read content block list, in block order. */
function attachmentRefsIn(content: unknown): readonly (ImageAttachmentRef | FileAttachmentRef)[] {
  if (!Array.isArray(content)) return []
  const refs: Array<ImageAttachmentRef | FileAttachmentRef> = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const candidate = block as { readonly type?: unknown; readonly attachment?: unknown }
    if ((candidate.type === 'image' || candidate.type === 'file')
      && typeof candidate.attachment === 'object' && candidate.attachment !== null) {
      refs.push(candidate.attachment as ImageAttachmentRef | FileAttachmentRef)
    }
  }
  return refs
}

/** Narrow a generated Session Remote failure to its service-owned error vocabulary. */
function toSessionResult<T>(result: RemoteResult<T>): ClientResult<T> {
  return result.ok ? result : { ok: false, error: result.error }
}
