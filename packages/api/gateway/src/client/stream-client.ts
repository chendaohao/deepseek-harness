/** Client owner for the Gateway multiplexed Remote stream socket. */
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type { ConnectionWebSocket } from '@deepseek-ai/dsh-client-connection/client'

import {
  parseRemoteStreamServerMessage,
  REMOTE_STREAM_MUX_PATH,
  type RemoteStreamClientMessage,
  type RemoteStreamServerMessage,
} from '../stream-protocol.ts'
import { Deque } from '@deepseek-ai/dsh-deque'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'

/**
 * Retryable physical Remote stream carrier failure. {@link RemoteStream} reconnects on any error whose `code` is
 * `gateway/carrier-lost`, so a domain `ended` callback may return a plain `Error` carrying that code. The code is
 * produced only inside this Client process; a `RemoteError` returned by the Host never counts as a carrier loss.
 */
export interface RemoteStreamCarrierFailure extends Error {
  /** Stable carrier-loss code; class identity is not part of the retry decision. */
  readonly code: 'gateway/carrier-lost'
}

const REMOTE_STREAM_CARRIER_CODE: RemoteStreamCarrierFailure['code'] = 'gateway/carrier-lost'

/** Physical Remote stream socket failure that may be retried by a domain transport. */
export class RemoteStreamCarrierError extends Error implements RemoteStreamCarrierFailure {
  readonly code: RemoteStreamCarrierFailure['code'] = REMOTE_STREAM_CARRIER_CODE

  /**
   * @param message - physical carrier failure description.
   * @param options - optional causal error.
   */
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'RemoteStreamCarrierError'
  }
}

/**
 * Whether a failure is a retryable carrier loss, judged by its `code` rather than its class. {@link RemoteStream} uses
 * this test, and domains that classify their own failures, such as a disconnected view, reuse it.
 * @param error - thrown or returned failure.
 * @returns true for a locally produced `Error` whose `code` is `gateway/carrier-lost`; false for any `RemoteError`,
 * which reached this Client from the Host and terminates the stream even when it carries that code.
 */
export function isRemoteStreamCarrierFailure(error: unknown): error is RemoteStreamCarrierFailure {
  return error instanceof Error && remoteErrorOf(error) === undefined
    && 'code' in error && error.code === REMOTE_STREAM_CARRIER_CODE
}

interface SocketWaiter {
  readonly revision: number
  resolve(socket: ConnectionWebSocket): void
  reject(error: unknown): void
}

interface UplinkPump {
  /** Settles once the pump has stopped sending. */
  readonly done: Promise<void>
  /** Interrupt the pump, including a read blocked on the caller's iterator, and release the iterator. */
  stop(): void
}

/** One open logical stream: its downlink frames and, once the `open` frame is out, its uplink pump. */
interface LogicalStream {
  readonly inbox: StreamInbox
  pump: UplinkPump | undefined
}

const UPLINK_DONE: IteratorReturnResult<undefined> = { value: undefined, done: true }
/** Maximum unconsumed downlink frames per logical stream before explicit carrier failure. */
const REMOTE_STREAM_INBOX_MAX_FRAMES = 10_000

/** Quiet-socket and bounded health-probe deadlines with the page-lifecycle seams they read. */
export interface MuxLivenessOptions {
  /**
   * Milliseconds of complete downlink silence after which the socket is treated
   * as dead. The Host sends a text liveness frame every heartbeat tick (2 s by
   * default), so this bounds how long a leg that died without a close event can
   * keep failing every logical stream behind one dead socket. 0 disables.
   */
  readonly timeoutMs: number
  /** Milliseconds an OPEN socket has to receive any frame during a requested health check. 0 disables probes. */
  readonly probeTimeoutMs: number
  /** Whether the page is currently hidden; a thawed frozen page must not count its own freeze as silence. */
  readonly isHidden?: () => boolean
  /** Whether the browser reports no network access; silence then has an explanation other than a dead leg. */
  readonly isOffline?: () => boolean
}

/** Host-injected liveness timing, present when the serving Host sends liveness frames. */
interface MuxLivenessGlobal {
  __DSH_MUX_LIVENESS__?: { readonly timeoutMs?: unknown; readonly probeTimeoutMs?: unknown }
}

/**
 * Resolve the mux liveness timing for this page.
 *
 * The deadline stays disarmed unless the Host injected one, because the Host is
 * also what sends the liveness frames the deadline watches. A page served by a
 * Host that predates those frames would otherwise count healthy quiet time as
 * silence and recycle a working socket on every idle stretch — a regression
 * worse than the stale leg the deadline exists to catch. The two halves
 * therefore ship as one deployment: a Host that injects the value is a Host that
 * emits the frames.
 * @returns the quiet-socket and health-probe deadlines plus live lifecycle readers.
 */
export function resolveMuxLiveness(): MuxLivenessOptions {
  const injected = (globalThis as MuxLivenessGlobal).__DSH_MUX_LIVENESS__
  // Disarmed when absent: an unknown value is never treated as the default.
  const timeoutMs = typeof injected?.timeoutMs === 'number' && Number.isFinite(injected.timeoutMs) && injected.timeoutMs >= 0
    ? injected.timeoutMs
    : 0
  const probeTimeoutMs = typeof injected?.probeTimeoutMs === 'number'
      && Number.isFinite(injected.probeTimeoutMs) && injected.probeTimeoutMs >= 0
    ? injected.probeTimeoutMs
    : 0
  const documentRef = (globalThis as { readonly document?: { readonly visibilityState?: string } }).document
  const navigatorRef = (globalThis as { readonly navigator?: { readonly onLine?: boolean } }).navigator
  return {
    timeoutMs,
    probeTimeoutMs,
    ...documentRef === undefined ? {} : { isHidden: () => documentRef.visibilityState === 'hidden' },
    ...navigatorRef === undefined ? {} : { isOffline: () => navigatorRef.onLine === false },
  }
}

/**
 * Keep one physical WebSocket and share it among independently cancellable
 * Remote streams. A carrier that supplies an in-process stream opener never
 * starts one.
 */
export class RemoteStreamMuxClient {
  private socket: ConnectionWebSocket | undefined
  private cancelCandidate: ((error: Error) => void) | undefined
  private keepAlive: Promise<void> | undefined
  private livenessTimer: ReturnType<typeof setTimeout> | undefined
  private probeTimer: ReturnType<typeof setTimeout> | undefined
  private probingSocket: ConnectionWebSocket | undefined
  private revision = 0
  private readonly streams = new Map<string, LogicalStream>()
  /**
   * Whether the last thing this client did was deliberately recycle its socket.
   *
   * A recycle replaces the physical socket before Connection learns that its
   * generation died, so the one replacement request that consequence produces
   * is already satisfied. A later request is a different story — that socket
   * really is stale — so the marker is consumed, never latched.
   */
  private recycleSuperseded = false
  private readonly waiters = new Set<SocketWaiter>()
  private readonly socketClosures = new Set<Promise<void>>()
  private running = false
  private disposed = false
  private failure: RemoteStreamCarrierFailure | undefined

  /**
   * @param openSocket - selected authenticated carrier; omission uses the browser socket.
   * @param waitForReconnect - answering Clients wait for Connection to replace a lost socket; passive Clients fail later opens immediately.
   * @param liveness - quiet-socket and health-probe deadlines with page-lifecycle readers; omission resolves the served page's timing.
   * @param dialTimeoutMs - physical opening deadline in milliseconds; 0 leaves it to Connection's generation deadline.
   */
  constructor(
    private readonly openSocket: (path: string) => ConnectionWebSocket = () => new WebSocket(remoteStreamUrl()),
    private readonly waitForReconnect = false,
    private readonly liveness: MuxLivenessOptions = resolveMuxLiveness(),
    private readonly dialTimeoutMs = 0,
  ) {}

  /** Ensure a physical attempt exists, following the current attempt once if needed. */
  start(): void {
    if (this.disposed) return
    this.running = true
    if (this.socket?.readyState === 1) return
    const pending = this.keepAlive
    if (pending === undefined) this.maintain()
    else void pending.then(() => { this.maintain() })
  }

  /**
   * Cancel the current socket or retry wait and start a fresh attempt.
   * Automatic recovery keeps a healthy pending dial; explicit reconnects and expired handshakes replace it.
   * @param replacePending - whether to cancel and replace an in-flight physical dial.
   */
  reconnect(replacePending = true): void {
    if (!this.running || this.disposed) return
    // Connection asks for a replacement because the generation it published is
    // gone, and a lost generation is usually this client's own deliberate
    // recycle: a foreground resume, a silence expiry, or a failed dial. That
    // recycle already dialed a replacement, so replacing again cancels a
    // working socket — the observed cost was two dials per foreground return
    // and two rounds of stream failures for one event. The marker is consumed
    // here, so any later request replaces normally.
    //
    // A replacement counts as dialed whether or not it has opened: a foreground
    // resume assigns `socket` only when the handshake completes, and Connection
    // learns of the lost generation long before that, so testing the socket
    // alone let every real resume fall through and cancel its own dial.
    if (this.recycleSuperseded && (this.socket !== undefined || this.keepAlive !== undefined)) {
      this.recycleSuperseded = false
      this.failure = undefined
      if (this.keepAlive === undefined) this.maintain()
      return
    }
    if (!replacePending && this.keepAlive !== undefined) {
      this.failure = undefined
      return
    }
    this.recycleSuperseded = false
    const failure = new RemoteStreamCarrierError('api gateway: Remote stream reconnect requested')
    const pending = this.keepAlive
    this.revision++
    this.failure = undefined
    this.cancelCandidate?.(failure)
    const socket = this.socket
    if (socket !== undefined) {
      this.socket = undefined
      this.failAll(failure)
      socket.close(4000, 'reconnect requested')
    }
    if (pending === undefined) this.maintain()
    else void pending.then(() => { this.maintain() })
  }

  /**
   * Open one logical stream on the persistent physical connection.
   * After an established socket is lost, answering Clients wait for Connection
   * to reconnect or for their signal to abort; passive Clients reject immediately.
   * An initial socket failure rejects both modes.
   * @param endpoint - Typert Remote stream endpoint.
   * @param payload - endpoint request encoded on the wire.
   * @param signal - cancellation for this logical stream.
   * @param uplink - the Client's items: each is sent as an `item` frame, its end as `end`; its `return()`
   * runs when the stream finishes, and its failure cancels the stream and fails the downlink.
   * @returns Host items until completion, cancellation, or failure.
   */
  async *open(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
    uplink?: AsyncIterable<unknown>,
  ): AsyncGenerator {
    signal.throwIfAborted()
    const streamId = randomUUID()
    const inbox = new StreamInbox()
    const stream: LogicalStream = { inbox, pump: undefined }
    let carrier: ConnectionWebSocket | undefined
    let opened = false
    let terminal = false
    const abort = (): void => { inbox.fail(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    try {
      const socket = await this.waitForSocket(signal)
      signal.throwIfAborted()
      carrier = socket
      this.streams.set(streamId, stream)
      this.send(socket, { type: 'open', streamId, endpoint, payload })
      opened = true
      if (uplink !== undefined) stream.pump = this.pumpUplink(socket, streamId, uplink, signal, inbox)
      while (true) {
        const frame = await inbox.next()
        signal.throwIfAborted()
        if (frame.type === 'item') {
          yield frame.value
          continue
        }
        terminal = true
        if (frame.type === 'error') {
          throw new RemoteError(frame.error.code as never, frame.error.message, frame.error.details as never)
        }
        return
      }
    } finally {
      signal.removeEventListener('abort', abort)
      this.streams.delete(streamId)
      stream.pump?.stop()
      if (opened && !terminal && carrier?.readyState === 1) {
        this.send(carrier, { type: 'cancel', streamId })
      }
      // The old generation's pump has stopped before a supervisor reopens the next one.
      if (stream.pump !== undefined) await stream.pump.done
    }
  }

  /**
   * Send the caller's uplink items on this generation's socket. `stop()`
   * interrupts a pump blocked on `uplink.next()` and releases the iterator: a
   * handle's queue closes at once, so `send()` throws from then on, and any
   * other iterator's `return()` is invoked without being awaited because a
   * generator blocked in `next()` only completes it once it yields.
   */
  private pumpUplink(
    socket: ConnectionWebSocket,
    streamId: string,
    uplink: AsyncIterable<unknown>,
    signal: AbortSignal,
    inbox: StreamInbox,
  ): UplinkPump {
    let stopped: PromiseWithResolvers<IteratorReturnResult<undefined>> | undefined
    const interruption: IteratorReturnResult<undefined> = { value: undefined, done: true }
    const uplinkIterator = uplink[Symbol.asyncIterator]()
    const state = { stopping: false, exhausted: false, released: false }
    const release = (): void => {
      if (state.released || state.exhausted) return
      state.released = true
      if (uplink instanceof ClientUplinkQueue) uplink.close()
      void Promise.resolve().then(() => uplinkIterator.return?.()).catch(() => undefined)
    }
    const done = (async (): Promise<void> => {
      try {
        while (true) {
          const stoppingBeforeRead = state.stopping
          if (stoppingBeforeRead) return
          // A stop promise belongs to one read, not the whole uplink history.
          stopped = Promise.withResolvers<IteratorReturnResult<undefined>>()
          const next = await Promise.race([uplinkIterator.next(), stopped.promise])
          stopped = undefined
          if (state.stopping || next === interruption || signal.aborted || this.socket !== socket) return
          if (next.done === true) {
            state.exhausted = true
            break
          }
          this.send(socket, { type: 'item', streamId, value: next.value })
        }
        this.send(socket, { type: 'end', streamId })
      } catch (error) {
        inbox.fail(error)
      } finally {
        stopped = undefined
        release()
      }
    })()
    return {
      done,
      stop: () => {
        if (state.stopping) return
        state.stopping = true
        stopped?.resolve(interruption)
        release()
      },
    }
  }

  /**
   * Permanently stop the carrier, close the physical socket, and fail every
   * active logical stream.
   * @returns once the connection attempt and every physical socket have closed.
   */
  async close(): Promise<void> {
    if (!this.disposed) {
      this.disposed = true
      this.running = false
      const error = new Error('api gateway: Remote stream client disposed')
      this.disarmLiveness()
      this.disarmProbe()
      this.failAll(error)
      for (const waiter of [...this.waiters]) waiter.reject(error)
      this.cancelCandidate?.(error)
      const socket = this.socket
      this.socket = undefined
      socket?.close(1000, 'disposed')
    }
    await this.keepAlive
    await Promise.all(this.socketClosures)
  }

  /**
   * Arm the quiet-socket deadline for one live socket. The Host sends a text
   * liveness frame on every heartbeat tick precisely because a browser cannot
   * observe Ping control frames; silence past this deadline therefore means the
   * leg died without a close event — the phone switching networks or the OS
   * tearing a suspended page's socket.
   * @param socket - the socket whose silence this deadline watches.
   */
  private armLiveness(socket: ConnectionWebSocket): void {
    this.disarmLiveness()
    const timeoutMs = this.liveness.timeoutMs
    if (timeoutMs <= 0) return
    this.livenessTimer = setTimeout(() => {
      this.livenessTimer = undefined
      // A frozen page's timers do not run, so an expiry can be the thaw itself
      // rather than evidence of a dead leg: re-arm instead of recycling while
      // hidden. The foreground return owns that recycle.
      if (this.liveness.isHidden?.() === true) {
        this.armLiveness(socket)
        return
      }
      // The browser reporting no network access explains the silence without a
      // dead leg, and Connection has already suspended its retries: recycling
      // here only spends a dial that cannot open. The return to `online` owns it.
      if (this.liveness.isOffline?.() === true) {
        this.armLiveness(socket)
        return
      }
      this.recycle(socket, new RemoteStreamCarrierError(
        `api gateway: Remote stream socket heard nothing for ${String(timeoutMs)} ms`,
      ))
    }, timeoutMs)
    // A pending deadline must not keep a Node test or CLI process alive; a
    // browser timer id is a number and has nothing to unref.
    const timer = this.livenessTimer as { unref?: () => void }
    timer.unref?.()
  }

  private disarmLiveness(): void {
    if (this.livenessTimer === undefined) return
    clearTimeout(this.livenessTimer)
    this.livenessTimer = undefined
  }

  /**
   * Give an OPEN socket one bounded window to prove its leg with any downlink frame.
   * A successful probe restores the ordinary quiet-socket deadline; timeout or loss
   * follows carrier recovery. Pending dials are shared, never duplicated.
   */
  probe(): void {
    if (!this.running || this.disposed) return
    const socket = this.socket
    if (socket === undefined) {
      if (this.keepAlive === undefined) this.maintain()
      return
    }
    if (socket.readyState !== 1) {
      this.recycle(socket, new RemoteStreamCarrierError('api gateway: Remote stream probe found a closed socket'))
      return
    }
    if (this.probingSocket === socket || this.liveness.probeTimeoutMs <= 0) return
    this.disarmLiveness()
    this.probingSocket = socket
    const timeoutMs = this.liveness.probeTimeoutMs
    this.probeTimer = setTimeout(() => {
      this.probeTimer = undefined
      if (this.probingSocket !== socket || this.socket !== socket) return
      this.probingSocket = undefined
      this.recycle(socket, new RemoteStreamCarrierError(
        `api gateway: Remote stream probe heard nothing within ${String(timeoutMs)} ms`,
      ))
    }, timeoutMs)
    const timer = this.probeTimer as { unref?: () => void }
    timer.unref?.()
  }

  private disarmProbe(): void {
    if (this.probeTimer !== undefined) clearTimeout(this.probeTimer)
    this.probeTimer = undefined
    this.probingSocket = undefined
  }

  /**
   * Replace the dead socket with a fresh dial, failing its logical streams with
   * a carrier error their domain supervisors reopen with fresh snapshots.
   * @param socket - the live socket whose silence or foreground return ended it.
   * @param error - carrier failure reported to every open logical stream.
   */
  private recycle(socket: ConnectionWebSocket, error: RemoteStreamCarrierError): void {
    this.socket = undefined
    this.recycleSuperseded = true
    this.disarmLiveness()
    this.disarmProbe()
    this.failAll(error)
    if (socket.readyState < 2) socket.close(4001, 'socket recycled')
    this.keepAlive = undefined
    this.maintain()
  }

  /**
   * Force one fresh physical socket for the offline foreground fallback or an
   * explicit carrier reset. A suspended page's TCP leg can drop frames or die
   * close event while still looking healthy, so any live socket is recycled —
   * its logical streams fail with a carrier error and their domain
   * supervisors reopen with fresh snapshots — and a hung dial is cut so the
   * reconnect loop redials instead of waiting for events a swallowed upgrade
   * never fires.
   */
  resume(): void {
    if (!this.running || this.disposed) return
    // Both an open socket and a pending candidate are replaced below, so the
    // replacement request their lost generation produces is already satisfied.
    this.recycleSuperseded = true
    this.disarmProbe()
    const socket = this.socket
    const error = new RemoteStreamCarrierError(
      'api gateway: Remote stream socket recycled on foreground return',
    )
    if (socket !== undefined) {
      this.socket = undefined
      this.disarmLiveness()
      this.failAll(error)
      socket.close(4001, 'foreground resync')
    } else {
      // A hung dial (never-opened candidate): cut the stale connect task so
      // the fresh attempt starts immediately instead of waiting for events a
      // swallowed upgrade never fires.
      this.cancelCandidate?.(error)
    }
    // The old connect task (if any) settled against the recycled candidate;
    // drop it so the fresh dial starts immediately.
    this.keepAlive = undefined
    this.maintain()
  }

  private async connect(): Promise<ConnectionWebSocket> {
    const socket = this.openSocket(REMOTE_STREAM_MUX_PATH)
    const closed = new Promise<void>((resolve) => { socket.addEventListener('close', () => { resolve() }, { once: true }) })
    this.socketClosures.add(closed)
    void closed.then(() => { this.socketClosures.delete(closed) })
    const connecting = new Promise<ConnectionWebSocket>((resolve, reject) => {
      let settled = false
      let dialTimer: ReturnType<typeof setTimeout> | undefined
      const clearDialTimer = (): void => {
        if (dialTimer !== undefined) clearTimeout(dialTimer)
        dialTimer = undefined
      }
      const rejectCandidate = (error: Error): void => {
        settled = true
        clearDialTimer()
        socket.removeEventListener('open', opened)
        socket.removeEventListener('message', received)
        this.cancelCandidate = undefined
        // Node ws emits error when a connecting socket is closed. Keep its
        // error listener until close even after rejecting the attempt.
        if (socket.readyState < 2) socket.close()
        reject(error)
      }
      const opened = (): void => {
        settled = true
        clearDialTimer()
        this.cancelCandidate = undefined
        this.socket = socket
        this.armLiveness(socket)
        for (const waiter of [...this.waiters]) waiter.resolve(socket)
        resolve(socket)
      }
      const failed = (): void => {
        if (!settled) {
          rejectCandidate(new RemoteStreamCarrierError(
            'api gateway: Remote stream WebSocket failed to open',
          ))
          return
        }
        const error = new RemoteStreamCarrierError('api gateway: Remote stream WebSocket failed')
        this.lost(socket, error)
        if (socket.readyState < 2) socket.close()
      }
      const closed = (): void => {
        socket.removeEventListener('open', opened)
        socket.removeEventListener('error', failed)
        socket.removeEventListener('message', received)
        if (!settled) {
          rejectCandidate(new RemoteStreamCarrierError(
            'api gateway: Remote stream WebSocket closed before opening',
          ))
          return
        }
        this.lost(socket)
      }
      const received = (event: { readonly data: unknown }): void => { this.receive(socket, event.data) }
      this.cancelCandidate = rejectCandidate
      socket.addEventListener('open', opened, { once: true })
      socket.addEventListener('error', failed)
      socket.addEventListener('message', received)
      socket.addEventListener('close', closed, { once: true })
      if (this.dialTimeoutMs > 0) {
        dialTimer = setTimeout(() => {
          rejectCandidate(new RemoteStreamCarrierError(
            `api gateway: Remote stream WebSocket did not open within ${String(this.dialTimeoutMs)} ms`,
          ))
        }, this.dialTimeoutMs)
        const timer = dialTimer as { unref?: () => void }
        timer.unref?.()
      }
    })
    return connecting
  }

  private waitForSocket(signal: AbortSignal): Promise<ConnectionWebSocket> {
    signal.throwIfAborted()
    if (this.socket?.readyState === 1) return Promise.resolve(this.socket)
    if (this.disposed) return Promise.reject(new Error('api gateway: Remote stream client disposed'))
    if (!this.running) return Promise.reject(new Error('api gateway: Remote stream client not started'))
    if (this.failure !== undefined) return Promise.reject(this.failure)
    return new Promise((resolve, reject) => {
      const aborted = (): void => { waiter.reject(signal.reason) }
      const cleanup = (): void => {
        this.waiters.delete(waiter)
        signal.removeEventListener('abort', aborted)
      }
      const waiter: SocketWaiter = {
        revision: this.revision,
        resolve: (socket) => {
          cleanup()
          resolve(socket)
        },
        reject: (error) => {
          cleanup()
          // AbortSignal.reason belongs to the caller and may intentionally be a non-Error sentinel.
          // oxlint-disable-next-line typescript/prefer-promise-reject-errors
          reject(error)
        },
      }
      this.waiters.add(waiter)
      signal.addEventListener('abort', aborted, { once: true })
    })
  }

  private receive(socket: ConnectionWebSocket, data: unknown): void {
    if (socket !== this.socket) return
    if (this.probingSocket === socket) this.disarmProbe()
    try {
      if (typeof data !== 'string') throw new Error('api gateway: Remote stream WebSocket requires text messages')
      const frame = parseRemoteStreamServerMessage(data)
      // Any frame proves the leg is alive, and the Host's liveness frame is the
      // one an idle socket receives: it re-arms the deadline, then ends here
      // because it belongs to no stream.
      this.armLiveness(socket)
      if (frame.type === 'liveness') return
      const stream = this.streams.get(frame.streamId)
      if (stream === undefined) return
      stream.inbox.push(frame)
      // A terminal frame ends the uplink now, not on the consumer's next read.
      if (frame.type !== 'item') stream.pump?.stop()
    } catch (error) {
      const failure = new RemoteStreamCarrierError('api gateway: invalid Remote stream frame', { cause: error })
      this.failAll(failure)
      this.lost(socket, failure)
      socket.close(4002, 'invalid Remote stream frame')
    }
  }

  private lost(
    socket: ConnectionWebSocket,
    error: RemoteStreamCarrierError = new RemoteStreamCarrierError(
      'api gateway: Remote stream WebSocket closed',
    ),
  ): void {
    if (this.socket !== socket) return
    const probeFailed = this.probingSocket === socket
    this.socket = undefined
    this.disarmLiveness()
    this.disarmProbe()
    if (!this.waitForReconnect) this.failure = error
    this.failAll(error)
    if (!this.waitForReconnect) {
      for (const waiter of [...this.waiters]) waiter.reject(error)
    }
    if (probeFailed && this.running && !this.disposed) {
      this.recycleSuperseded = true
      this.keepAlive = undefined
      this.maintain()
    }
  }

  private maintain(): void {
    if (!this.running || this.disposed) return
    if (this.socket?.readyState === 1 || this.keepAlive !== undefined) return
    const revision = this.revision
    this.failure = undefined
    const startedAt = performance.now()
    const task = this.connect().then(
      () => {
        const durationMs = Math.round(performance.now() - startedAt)
        console.info(`[recovery-timing] phase=dial outcome=ok durationMs=${String(durationMs)}`)
        return undefined
      },
      (error: unknown) => {
        const outcome = this.disposed || this.revision !== revision || this.recycleSuperseded ? 'cancelled' : 'error'
        const durationMs = Math.round(performance.now() - startedAt)
        console.info(`[recovery-timing] phase=dial outcome=${outcome} durationMs=${String(durationMs)}`)
        if (!this.running) return
        const failure = isRemoteStreamCarrierFailure(error) ? error
          : new RemoteStreamCarrierError('api gateway: Remote stream WebSocket failed to open', { cause: error })
        if (this.revision === revision) this.failure = failure
        for (const waiter of [...this.waiters]) {
          if (waiter.revision <= revision) waiter.reject(failure)
        }
      },
    )
    this.keepAlive = task
    void task.then(() => {
      if (this.keepAlive === task) this.keepAlive = undefined
    })
  }

  private failAll(error: unknown): void {
    for (const stream of this.streams.values()) {
      stream.inbox.fail(error)
      stream.pump?.stop()
    }
  }

  private send(socket: ConnectionWebSocket, message: RemoteStreamClientMessage): void {
    socket.send(JSON.stringify(message))
  }
}

class StreamInbox {
  private readonly frames = new Deque<RemoteStreamServerMessage>()
  private wake: (() => void) | undefined
  private failure: Error | undefined

  push(frame: RemoteStreamServerMessage): void {
    if (this.failure !== undefined) return
    if (this.frames.size >= REMOTE_STREAM_INBOX_MAX_FRAMES) {
      this.fail(new RemoteStreamCarrierError(
        `api gateway: Remote stream inbox exceeded ${String(REMOTE_STREAM_INBOX_MAX_FRAMES)} frames`,
      ))
      return
    }
    this.frames.pushBack(frame)
    this.wake?.()
    this.wake = undefined
  }

  fail(error: unknown): void {
    if (this.failure !== undefined) return
    this.failure = error instanceof Error ? error : new Error(String(error), { cause: error })
    this.frames.clear()
    this.wake?.()
    this.wake = undefined
  }

  async next(): Promise<RemoteStreamServerMessage> {
    while (this.frames.size === 0) {
      if (this.failure !== undefined) throw this.failure
      await new Promise<void>((resolve) => { this.wake = resolve })
    }
    return this.frames.popFront() as RemoteStreamServerMessage
  }
}

/**
 * Uplink items a stream handle queues for its carrier: the mux pump or the
 * in-process Host decoder iterates it as the stream's uplink. `end()` is the
 * Client half-close; `close()` marks the stream terminated, after which
 * `push()` throws. One consumer reads it, one read at a time.
 */
export class ClientUplinkQueue implements AsyncIterable<unknown>, AsyncIterator<unknown> {
  private readonly items = new Deque<unknown>()
  private ended = false
  private closed = false
  private wake: (() => void) | undefined

  /** @param endpoint - canonical Remote endpoint named by failures. */
  constructor(private readonly endpoint: string) {}

  /**
   * Queue one item for the carrier.
   * @param item - item the Host validates against the method's uplink codec.
   * @throws {Error} after `end()` or once the stream has terminated.
   */
  push(item: unknown): void {
    if (this.closed) throw new Error(`client api: ${this.endpoint} stream has terminated`)
    if (this.ended) throw new Error(`client api: ${this.endpoint} uplink was ended`)
    this.items.pushBack(item)
    this.signal()
  }

  /** Half-close: the carrier reads the queued items, then `end`. Idempotent; ignored after termination. */
  end(): void {
    if (this.ended || this.closed) return
    this.ended = true
    this.signal()
  }

  /** The carrier stopped reading: the logical stream terminated or was disposed. Idempotent. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.items.clear()
    this.signal()
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return this
  }

  /**
   * Take the next queued item, waiting for one; ends after `end()` or `close()`.
   * @returns the next item, or the end of the uplink.
   * @throws {Error} when a read is already pending.
   */
  async next(): Promise<IteratorResult<unknown>> {
    while (true) {
      if (this.closed) return UPLINK_DONE
      if (this.items.size > 0) return { value: this.items.popFront(), done: false }
      if (this.ended) return UPLINK_DONE
      if (this.wake !== undefined) throw new Error(`client api: ${this.endpoint} uplink has one pending read`)
      await new Promise<void>((resolve) => { this.wake = resolve })
    }
  }

  /**
   * The carrier is done with the uplink: close it.
   * @returns the end of the uplink.
   */
  return(): Promise<IteratorResult<unknown>> {
    this.close()
    return Promise.resolve(UPLINK_DONE)
  }

  private signal(): void {
    const wake = this.wake
    this.wake = undefined
    wake?.()
  }
}

function remoteStreamUrl(): string {
  // The mux route is registered absolute; a page resolves its document-relative
  // form against its own document base. A shell-owned Host on another origin
  // supplies that base through the transport.
  const globals = globalThis as { __DSH_TRANSPORT__?: { streamBaseUrl?: string } }
  const url = new URL(REMOTE_STREAM_MUX_PATH.slice(1), globals.__DSH_TRANSPORT__?.streamBaseUrl ?? document.baseURI)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.href
}

/** Injection seams for {@link installForegroundResync}. */
export interface ForegroundResyncOptions {
  /** Immediate Connection recovery for the offline fallback; omission only recycles the mux. */
  readonly reconnect?: () => void
  /** Whether the browser reports no network access; omission reads `navigator.onLine`. */
  readonly isOffline?: () => boolean
  /** Phone-web gate; defaults to {@link isPhoneWeb}. */
  readonly isPhone?: () => boolean
  /** Page-lifecycle targets; defaults to the browser `document` and `window`. */
  readonly targets?: { readonly visibility: EventTarget; readonly page: EventTarget }
  /** Visibility reader; defaults to `document.visibilityState`. */
  readonly visibilityState?: () => string
}

/**
 * Whether this page load runs on a phone-class device: a touch-primary
 * pointer with no hover capability (phones and small tablets; a laptop
 * touchscreen has `(hover: hover)` and must not churn streams on tab
 * switches), with a mobile user-agent fallback for runtimes without
 * `matchMedia`.
 * @returns whether this page load is phone web.
 */
export function isPhoneWeb(): boolean {
  if (typeof matchMedia === 'function') {
    if (matchMedia('(hover: hover)').matches) return false
    if (matchMedia('(pointer: coarse)').matches) return true
  }
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)
}

/**
 * Wire real phone background-to-foreground transitions to a bounded mux health
 * check, and return the uninstaller. A healthy socket and its streams stay open;
 * only a failed probe recycles them. A browser still reporting offline keeps the
 * forced Connection recovery and socket replacement fallback. Initial visible or
 * non-persisted pageshow events install no recovery of their own.
 * @param client - the mux client whose socket the foreground return probes.
 * @param options - offline recovery, phone gate, and page-lifecycle seams.
 * @returns an uninstaller.
 */
export function installForegroundResync(
  client: RemoteStreamMuxClient,
  options: ForegroundResyncOptions = {},
): () => void {
  if (!(options.isPhone ?? isPhoneWeb)()) return noop
  const globals = globalThis as {
    document?: Document
    navigator?: { readonly onLine?: boolean }
    window?: EventTarget
  }
  const visibilityTarget = options.targets?.visibility ?? globals.document
  const pageTarget = options.targets?.page ?? globals.window
  if (visibilityTarget === undefined || pageTarget === undefined) return noop
  const documentRef = globals.document
  const readVisibility = options.visibilityState ?? (documentRef === undefined
    ? (): string => 'visible'
    : (): string => documentRef.visibilityState)
  const readOffline = options.isOffline ?? ((): boolean => globals.navigator?.onLine === false)
  let resyncRequired = false
  const resume = (): void => {
    if (!resyncRequired) return
    resyncRequired = false
    if (readOffline()) {
      options.reconnect?.()
      client.resume()
    } else {
      client.probe()
    }
  }
  const onVisibility = (): void => {
    if (readVisibility() === 'visible') resume()
    else resyncRequired = true
  }
  const onPageShow = (event: Event): void => {
    if ((event as PageTransitionEvent).persisted) resume()
  }
  const onPageHide = (): void => { resyncRequired = true }
  visibilityTarget.addEventListener('visibilitychange', onVisibility)
  pageTarget.addEventListener('pageshow', onPageShow)
  pageTarget.addEventListener('pagehide', onPageHide)
  return () => {
    visibilityTarget.removeEventListener('visibilitychange', onVisibility)
    pageTarget.removeEventListener('pageshow', onPageShow)
    pageTarget.removeEventListener('pagehide', onPageHide)
  }
}

function noop(): void {}
