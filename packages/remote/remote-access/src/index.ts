/**
 * @deepseek-ai/dsh-remote-access — the remote-access consumer of the
 * remote-tunnel capability for the dsh Web GUI. When enabled (the shipped
 * row derives it from the --remote flag), it owns the pairing secret, the
 * revocable device registry, the loopback reverse proxy with its pairing gate,
 * the /pair/<token> exchange, the tunnel lifecycle with restart on child exit,
 * the terminal URL + QR-code surface, and the desktop-only /remote/* control
 * plane the in-GUI panel drives. It registers DSH_REMOTE_URL through the
 * shell-env seam.
 * @module @deepseek-ai/dsh-remote-access
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import qrcode from 'qrcode-terminal'
import type { RemoteTunnelSession } from '@deepseek-ai/dsh-remote-tunnel'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-shell-env'
import { ensurePairingSecret } from './secret.ts'
import { createAccessPolicy } from './policy.ts'
import { createRemoteProxy, PROXIED_HEADER, type RemoteProxyHandle } from './proxy.ts'
import { DeviceRegistry, TOKEN_TTL_MS } from './devices.ts'
import type { RemoteControlState, RemotePhase, RemoteStatusBroadcast } from './types.ts'

/** Restart attempts after an unexpected tunnel exit before giving up. */
const RESTART_MAX = 5
/** Backoff before each restart attempt, linear in the attempt number. */
const RESTART_BACKOFF_BASE_MS = 2_000
/**
 * How long a session must stay open before its exit stops counting as a
 * failure. Without this window a tunnel that reports its URL and then drops
 * immediately would refund the restart budget on every cycle.
 */
const STABLE_WINDOW_MS = 60_000

/** Test hook: restart budget, backoff base, and stability window, overridable so tests need no real waits. */
export const internals = {
  restartMax: RESTART_MAX,
  restartBackoffBaseMs: RESTART_BACKOFF_BASE_MS,
  stableWindowMs: STABLE_WINDOW_MS,
}
/** Relative pairing path prefix the QR encodes. */
const PAIR_PATH = '/pair/'
/** Action suffix the control plane accepts on the device path. */
const DEVICE_REVOKE_SUFFIX = '/revoke'
/** Action suffix renaming one device (the new label rides the `name` query param). */
const DEVICE_RENAME_SUFFIX = '/rename'
/** Maximum length of a user-assigned device label. */
const DEVICE_NAME_MAX = 40

/** Plugin config: activation, secret rotation, and relay compression. */
export interface Config {
  /** Whether the proxy, gate, and tunnel run at all; false leaves the plugin inert. */
  enabled: boolean
  /** Rotate the persisted pairing secret and revoke every device before opening the tunnel. */
  resetSecret: boolean
  /**
   * Per-message compression on the relay's remote-facing WebSocket hop.
   *
   * The Host-facing hop never compresses; see `RemoteProxyOptions`.
   * @default 'deflate'
   */
  readonly websocketCompression?: 'none' | 'deflate'
}

/**
 * Deployment policy after schema defaults have been applied. The compression
 * choice always has a value by then, so the resolved face narrows it once here
 * instead of every consumer defaulting it again.
 */
interface ResolvedConfig extends Config {
  /** Per-message compression on the relay's remote-facing WebSocket hop. @default 'deflate' */
  readonly websocketCompression: 'none' | 'deflate'
}

export const Config: z<Config, ResolvedConfig> = z.object({
  enabled: z.boolean().default(false),
  resetSecret: z.boolean().default(false),
  websocketCompression: z.union([z.const('none'), z.const('deflate')]).default('deflate'),
})

/**
 * Connection face this package consumes structurally, so it keeps its
 * dependency set while still reusing the Host's browser-trust fence. Every
 * member is optional at the type level only because a hand-composed deployment
 * may mount this package without the Connection row; the control plane refuses
 * every request in that case rather than serving an unauthenticated surface.
 */
interface IndexConnectionFence {
  /**
   * Application root URL carrying the process launch token.
   * @param baseUrl - canonical browser origin without credentials.
   * @returns the root URL whose visit mints the browser-auth cookie, or
   *   undefined when no registered credential provider mints browser sessions.
   */
  authenticatedUrl(baseUrl: string): string | undefined
  /**
   * Apply the Host/Origin fence and browser authentication to one request.
   * @param request - the request's headers.
   * @returns the admitted Peer, or the status refusing the request.
   */
  admit(request: { readonly headers: IncomingMessage['headers'] }):
    | { readonly peer: { readonly principal: { readonly kind: string } } }
    | { readonly rejection: 401 | 403 }
}

/**
 * The remote-pairing Service (ctx key `remotePairing`): pairing gate, device
 * registry, reverse proxy, tunnel lifecycle, and the URL/QR + control-plane
 * presentation of the capability. `remoteAccess` belongs to
 * `dsh-api-remote-access`, the Gateway's method-level access policies.
 */
export class RemoteAccess extends Service {
  static inject = ['remoteTunnel', 'webServer', 'shellEnv']
  static Config = Config

  private secret: Buffer | undefined
  private proxy: RemoteProxyHandle | undefined
  private session: RemoteTunnelSession | undefined
  private devices: DeviceRegistry | undefined
  private disposed = false
  private phase: RemotePhase = 'disabled'
  /** Consecutive tunnel failures since the last session that outlived the stability window. */
  private failures = 0
  private nextRetryAt: number | null = null
  private lastError: string | null = null
  private pairUrl: string | null = null
  private pairExpiresAt: number | null = null
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  /** When the current session opened; 0 while no session is open. */
  private openedAt = 0
  /** Bumped per tunnel open so a late close of an older session cannot clear the newer one. */
  private generation = 0
  /** Revocations applied in memory whose roster write has not landed; a repeated request retries the write. */
  private readonly pendingRevocations = new Set<string>()
  /** One shared stop attempt, including its roster write and tunnel close. */
  private stopTask: Promise<{ persisted: boolean; closed: boolean }> | undefined
  /** Session whose close failed or remains unconfirmed; start must settle it before opening another. */
  private pendingClose: RemoteTunnelSession | undefined
  /** Whether the last stop needs another attempt before remote control may start. */
  private stopRecovery = false

  /**
   * @param ctx - owning Cordis context with the tunnel, webserver, and shell-env services.
   * @param config - validated {@link Config}.
   */
  constructor(ctx: Context, private readonly config: ResolvedConfig) {
    super(ctx, 'remotePairing')
    this.ctx.effect(() => async () => {
      this.disposed = true
      this.cancelRetry()
      /* v8 ignore next -- unreachable: the dispose effect registers only after Service.init built the registry. */
      if (this.devices !== undefined) {
        this.devices.onChange = undefined
        this.devices.onLivenessPersist = undefined
      }
      // Each cleanup owns an independent outcome: a failed child close must not
      // skip proxy teardown or the final roster drain.
      const results = await Promise.allSettled([
        this.session?.close(),
        this.pendingClose?.close(),
        this.stopTask,
        this.proxy?.close(),
        this.devices?.drain(),
      ])
      const errors: unknown[] = []
      for (const result of results) {
        if (result.status === 'rejected') errors.push(result.reason)
      }
      if (errors.length > 0) throw new AggregateError(errors, 'remote-access: disposal failed')
    }, 'remotePairing.dispose')
  }

  async [Service.init](): Promise<void> {
    // Registered before the enabled check: a disabled deployment answers the
    // panel with phase 'disabled' instead of a failed fetch, which is the one
    // state the settings page can actually explain.
    this.registerControlPlane()
    if (!this.config.enabled) return
    // Resolved at init: the harness home must reflect the live environment.
    this.secret = await ensurePairingSecret(dshHomePath('secrets', 'remote-pair'), this.config.resetSecret)
    this.devices = new DeviceRegistry(dshHomePath('secrets', 'remote-roster.json'))
    await this.devices.load()
    // A host that was down past a binding's window must not resurrect it.
    this.devices.pruneExpired(Date.now())
    if (this.config.resetSecret) {
      this.devices.revokeAll()
      await this.persistDevices()
    }
    // Wire the emitter before the proxy starts serving: a pairing can register
    // a device as soon as the gate accepts traffic.
    this.devices.onChange = (structural) => {
      this.emitDeviceChange()
      if (structural) void this.persistDevices()
    }
    this.devices.onLivenessPersist = () => { void this.persistDevices() }
    const policy = createAccessPolicy(this.secret, this.devices, {
      // The control plane's stop action must also close this gate: without the
      // check, a QR the user copied before stopping would still pair a device.
      pairingEnabled: () => this.phase !== 'stopped',
      // Local extension: the webserver's browser-auth fence (connection) is a
      // second layer behind the pairing gate. Hand the just-paired device the
      // launch-token login URL so its 302 mints the authority cookie over the
      // rewritten loopback Host; without it every paired tunnel visit stops at
      // the fence's 401. Structural typing keeps remote-access free of a
      // package dependency on the connection capability.
      indexLoginUrl: () => {
        const connection = this.connection()
        const session = this.session
        return connection === undefined || session === undefined
          ? undefined
          : connection.authenticatedUrl(session.url)
      },
      // The pairing cookie becomes durable before the 302 hands it to the
      // browser; a failed write must not look like a successful pairing.
      persistPairing: () => this.persistDevices(),
    })
    // The webserver binds either the loopback address or the all-interfaces
    // wildcard; only the wildcard needs mapping to a connectable destination.
    const targetHost = this.ctx.webServer.host === '0.0.0.0' ? '127.0.0.1' : this.ctx.webServer.host
    const targetPort = this.ctx.webServer.port
    if (targetPort === undefined) {
      throw new Error('remote-access: the Web server has not bound a port; activate it before the tunnel proxy')
    }
    this.proxy = await createRemoteProxy({
      targetPort,
      targetHost,
      policy,
      websocketCompression: this.config.websocketCompression,
    })
    this.registerShellEnv()
    this.ctx.on('remote-tunnel/state', (state) => {
      /* v8 ignore next -- the listener unloads with the fiber, so disposal cannot race an ended event */
      if (this.disposed) return
      // Only the exit fact is consumed here. A failed open reaches this package
      // twice — the provider emits `failed` and then rejects with the same
      // message — so counting the event as well would spend two budget units
      // per attempt and halve the retry budget. The rejection handler in
      // `openTunnelLoop` is the single accounting point.
      if (state.status === 'ended') this.handleSessionEnded()
    })
    // Open after the Loader settles, like the web-app URL line: the printed
    // pair URL must not precede sibling rows (the /api route) mounting.
    const settled = (this.ctx.get('loader') as { await(): Promise<void> } | undefined)?.await()
    if (settled === undefined) void this.openTunnelLoop()
    else {
      void settled.then(() => {
        if (!this.disposed && this.ctx.get('webServer') !== undefined) void this.openTunnelLoop()
      }, () => {})
    }
  }

  /** Open one tunnel session over the proxy port; prints the pair URL on success. */
  private async openTunnelLoop(): Promise<void> {
    /* v8 ignore next -- every call site checks disposal before invoking; the guard covers re-entry */
    if (this.isDisposed() || this.proxy === undefined || this.phase === 'stopped') return
    const generation = ++this.generation
    this.phase = 'starting'
    this.nextRetryAt = null
    this.emitStatus()
    try {
      const session = await this.ctx.remoteTunnel.open(this.proxy.port)
      // Re-read through the method: disposal may have run during the awaited open.
      if (this.isDisposed() || generation !== this.generation) {
        await session.close()
        return
      }
      this.session = session
      this.openedAt = Date.now()
      this.phase = 'open'
      this.lastError = null
      this.nextRetryAt = null
      this.printPairUrl(session.url)
      this.emitStatus()
    } catch (error) {
      if (this.isDisposed() || generation !== this.generation) return
      this.handleOpenFailed(error instanceof Error ? error.message : String(error))
    }
  }

  /** Record one failed open and schedule the next attempt inside the budget. */
  private handleOpenFailed(message: string): void {
    if (this.phase === 'stopped') return
    this.lastError = message
    this.failures++
    this.ctx.logger.error('remote-access: could not start the remote tunnel: %s', message)
    this.scheduleRetry()
  }

  /**
   * Record one unexpected session end and schedule the next attempt.
   *
   * A session that outlived the stability window was healthy: its exit starts a
   * fresh budget. One that dropped inside the window is part of a failure
   * streak, so it spends a budget unit — without that, `failures` stays at zero,
   * the backoff multiplies out to zero, and a tunnel that reports a URL and dies
   * immediately reopens at full speed forever.
   */
  private handleSessionEnded(): void {
    if (this.phase === 'stopped') return
    const stable = this.openedAt !== 0 && Date.now() - this.openedAt >= internals.stableWindowMs
    this.failures = stable ? 0 : this.failures + 1
    this.session = undefined
    this.pairUrl = null
    this.pairExpiresAt = null
    this.openedAt = 0
    this.scheduleRetry()
  }

  /** Arm the next open attempt, or give up when the budget is spent. */
  private scheduleRetry(): void {
    this.cancelRetry()
    if (this.isDisposed() || this.phase === 'stopped') return
    if (this.failures >= internals.restartMax) {
      this.phase = 'failed'
      this.nextRetryAt = null
      this.ctx.logger.error('remote-access: the tunnel failed %d times; giving up until a manual retry', internals.restartMax)
      this.emitStatus()
      return
    }
    const delay = internals.restartBackoffBaseMs * this.failures
    this.phase = 'retrying'
    this.nextRetryAt = Date.now() + delay
    this.emitStatus()
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      void this.openTunnelLoop()
    }, delay)
    // A pending retry must not hold the process open on shutdown.
    this.retryTimer.unref()
  }

  /** Cancel a pending automatic retry. */
  private cancelRetry(): void {
    if (this.retryTimer === undefined) return
    clearTimeout(this.retryTimer)
    this.retryTimer = undefined
  }

  /** Print the pairing URL line plus its terminal QR code (one-time token). */
  private printPairUrl(url: string): void {
    /* v8 ignore next -- unreachable: the tunnel opens only after Service.init built the registry. */
    if (this.devices === undefined) return
    const { pairUrl } = this.mintPairUrl(url)
    console.log('dsh web remote: ' + pairUrl)
    qrcode.generate(pairUrl, { small: true }, (qr) => { console.log(qr) })
  }

  /** Mint one one-time pairing URL for an open tunnel and remember its window. */
  private mintPairUrl(url: string): { pairUrl: string; expiresAt: number } {
    /* v8 ignore next -- unreachable: the tunnel opens only after Service.init built the registry. */
    const now = Date.now()
    const token = this.devices?.issueToken(now) ?? ''
    const pairUrl = url + PAIR_PATH + token
    this.pairUrl = pairUrl
    this.pairExpiresAt = now + TOKEN_TTL_MS
    return { pairUrl, expiresAt: this.pairExpiresAt }
  }

  /** Whether the owning fiber disposed this service. */
  private isDisposed(): boolean {
    return this.disposed
  }

  /** The Connection fence, when this deployment mounted it. */
  private connection(): IndexConnectionFence | undefined {
    return this.ctx.get('connection') as IndexConnectionFence | undefined
  }

  private registerShellEnv(): void {
    this.ctx.shellEnv.register({
      name: 'remote-access',
      variables: {
        DSH_REMOTE_URL: { description: 'Public HTTPS URL of the active remote tunnel for this Web GUI.' },
      },
      resolve: () => this.session === undefined ? {} : { DSH_REMOTE_URL: this.session.url },
    })
  }

  /** Desktop-only control plane backing the in-GUI remote panel; tunnel traffic is refused. */
  private registerControlPlane(): void {
    this.ctx.effect(
      // `anonymous` keeps the WebServer's Host/Origin fence (the Connection
      // plugin still denies an untrusted authority for an anonymous route) and
      // leaves credential verification to {@link handleControl}. The route must
      // answer 403 to tunnel traffic before any credential question, and the
      // WebServer's own `required` check would answer 401 first.
      () => this.ctx.webServer.register({
        kind: 'prefix',
        path: '/remote',
        auth: 'anonymous',
        handler: this.handleControl.bind(this),
      }),
      'remote-access: control plane',
    )
  }

  /**
   * Answer one control-plane request.
   *
   * The plane mints pairing links and revokes devices, so it carries the same
   * browser fences as `/api`: tunnel traffic is refused outright, then the
   * Connection Host/Origin fence and browser authentication run, and only an
   * `owner` principal proceeds. Without the fence mounted the plane refuses
   * everything rather than serving an unauthenticated surface — the loopback
   * bind alone is not an authentication decision, because any page in the
   * desktop browser can post here.
   */
  private handleControl(req: IncomingMessage, res: ServerResponse): void {
    if (req.headers[PROXIED_HEADER] !== undefined) {
      refuse(res, 403, 'forbidden')
      return
    }
    const connection = this.connection()
    if (connection === undefined) {
      refuse(res, 403, 'the remote control plane requires the Connection service')
      return
    }
    const admission = connection.admit(req)
    if ('rejection' in admission) {
      refuse(res, admission.rejection, admission.rejection === 401 ? 'unauthorized' : 'forbidden')
      return
    }
    if (admission.peer.principal.kind !== 'owner') {
      refuse(res, 403, 'forbidden')
      return
    }
    const url = new URL(req.url ?? '/', 'http://x')
    const rawPath = url.pathname
    if (req.method === 'GET' && rawPath === '/remote/state') {
      this.respondState(res)
      return
    }
    if (req.method === 'GET' && rawPath === '/remote/devices') {
      this.respondDevices(res)
      return
    }
    if (req.method === 'POST' && rawPath === '/remote/pair/issue') {
      this.issuePair(res)
      return
    }
    if (req.method === 'POST' && rawPath === '/remote/start') {
      void this.startRemote(res)
      return
    }
    if (req.method === 'POST' && rawPath === '/remote/stop') {
      void this.stopAll(res)
      return
    }
    if (req.method === 'POST' && rawPath === '/remote/retry') {
      void this.retryNow(res)
      return
    }
    if (req.method === 'POST' && rawPath.startsWith('/remote/devices/')) {
      const rest = rawPath.slice('/remote/devices/'.length)
      const suffix = rest.endsWith(DEVICE_REVOKE_SUFFIX)
        ? DEVICE_REVOKE_SUFFIX
        : rest.endsWith(DEVICE_RENAME_SUFFIX) ? DEVICE_RENAME_SUFFIX : undefined
      if (suffix === undefined) {
        refuse(res, 404, 'not found')
        return
      }
      let deviceId: string
      try {
        deviceId = decodeURIComponent(rest.slice(0, -suffix.length))
      } catch {
        // A malformed percent-encoding must not escape as an uncaught URIError.
        refuse(res, 400, 'bad device id')
        return
      }
      if (suffix === DEVICE_REVOKE_SUFFIX) {
        void this.revokeDevice(deviceId, res)
        return
      }
      const name = url.searchParams.get('name')?.trim() ?? ''
      void this.renameDevice(deviceId, name, res)
      return
    }
    refuse(res, 404, 'not found')
  }

  private respondState(res: ServerResponse): void {
    const state: RemoteControlState = {
      phase: this.phase,
      tunnelUrl: this.session?.url ?? null,
      attempt: this.failures,
      nextRetryAt: this.nextRetryAt,
      lastError: this.lastError,
      pairUrl: this.phase === 'open' ? this.pairUrl : null,
      pairExpiresAt: this.phase === 'open' ? this.pairExpiresAt : null,
      /* v8 ignore next -- unreachable: the route exists only after Service.init built the registry. */
      devices: this.devices?.snapshotWithExpiry() ?? [],
    }
    writeJson(res, 200, state)
  }

  private respondDevices(res: ServerResponse): void {
    /* v8 ignore next -- unreachable: the route exists only after Service.init built the registry. */
    writeJson(res, 200, { devices: this.devices?.snapshotWithExpiry() ?? [] })
  }

  private issuePair(res: ServerResponse): void {
    const url = this.session?.url
    if (url === undefined || this.phase !== 'open') {
      refuse(res, 503, 'tunnel unavailable')
      return
    }
    /* v8 ignore next 4 -- unreachable: the route exists only after Service.init built the registry. */
    if (this.devices === undefined) {
      refuse(res, 500, 'device store unavailable')
      return
    }
    const { pairUrl, expiresAt } = this.mintPairUrl(url)
    writeJson(res, 200, { url: pairUrl, expiresAt })
  }

  /** Share one in-flight stop so repeated requests cannot report different outcomes. */
  private runStop(): Promise<{ persisted: boolean; closed: boolean }> {
    if (this.stopTask !== undefined) return this.stopTask
    const task = this.performStop()
    this.stopTask = task
    void task.finally(() => {
      if (this.stopTask === task) this.stopTask = undefined
    })
    return task
  }

  /**
   * Stop remote control: revoke every device, invalidate the outstanding
   * pairing token, close the tunnel, and cancel any pending retry. Reaching the
   * public hostname again requires an explicit start.
   */
  private async performStop(): Promise<{ persisted: boolean; closed: boolean }> {
    this.cancelRetry()
    this.phase = 'stopped'
    this.lastError = null
    this.nextRetryAt = null
    this.failures = 0
    this.pairUrl = null
    this.pairExpiresAt = null
    this.devices?.clearTokens()
    this.devices?.revokeAll()
    const session = this.session ?? this.pendingClose
    this.session = undefined
    this.pendingClose = session
    this.openedAt = 0
    this.generation++
    // Persistence and child teardown have independent failure outcomes: a disk
    // failure must not leave the tunnel running, and a close failure must not
    // skip the roster write. Success is reported only when both completed.
    const [persisted, closed] = await Promise.all([
      this.persistDevices(),
      this.closeSession(session),
    ])
    if (closed) this.pendingClose = undefined
    if (persisted) this.pendingRevocations.clear()
    this.stopRecovery = !persisted || !closed
    this.emitStatus()
    return { persisted, closed }
  }

  private async stopAll(res: ServerResponse): Promise<void> {
    const { persisted, closed } = await this.runStop()
    if (!persisted || !closed) {
      refuse(res, 500, 'remote stop did not complete; check status and retry')
      return
    }
    writeJson(res, 200, {})
  }

  /** Start remote control again after an explicit stop. */
  private async startRemote(res: ServerResponse): Promise<void> {
    if (this.phase !== 'stopped' && this.phase !== 'failed') {
      writeJson(res, 200, {})
      return
    }
    if (this.stopTask !== undefined || this.stopRecovery) {
      // Start is also the recovery seat for a failed stop: never open a new
      // public hostname until the previous roster and child are both settled.
      const { persisted, closed } = await this.runStop()
      if (!persisted || !closed) {
        refuse(res, 500, 'previous stop did not complete; retry start')
        return
      }
    }
    this.failures = 0
    this.lastError = null
    // Cleared before the re-open: openTunnelLoop refuses to run while stopped.
    this.phase = 'starting'
    writeJson(res, 200, {})
    await this.openTunnelLoop()
  }

  /** Retry after the automatic budget was spent, keeping the device roster. */
  private async retryNow(res: ServerResponse): Promise<void> {
    if (this.phase === 'stopped') {
      refuse(res, 409, 'remote control is stopped')
      return
    }
    if (this.phase === 'open' || this.phase === 'starting') {
      writeJson(res, 200, {})
      return
    }
    // A scheduled retry would otherwise fire on top of this one and open a
    // second tunnel over the same proxy, orphaning the first public hostname.
    this.cancelRetry()
    this.failures = 0
    this.lastError = null
    writeJson(res, 200, {})
    await this.openTunnelLoop()
  }

  private async revokeDevice(deviceId: string, res: ServerResponse): Promise<void> {
    const retrying = this.pendingRevocations.has(deviceId)
    /* v8 ignore next -- unreachable: the route exists only after Service.init built the registry. */
    const removed = this.devices?.revoke(deviceId) ?? false
    if (!removed && !retrying) {
      refuse(res, 404, 'not found')
      return
    }
    // Keep the in-memory denial after a failed write. Retrying the same request
    // persists that denial instead of returning a misleading 404 while the old
    // roster still sits on disk.
    this.pendingRevocations.add(deviceId)
    if (!await this.persistDevices()) {
      refuse(res, 500, 'device revocation is active in memory but was not persisted; retry')
      return
    }
    this.pendingRevocations.delete(deviceId)
    writeJson(res, 200, {})
  }

  private async renameDevice(deviceId: string, name: string, res: ServerResponse): Promise<void> {
    if (name === '' || name.length > DEVICE_NAME_MAX) {
      refuse(res, 400, 'invalid device name')
      return
    }
    /* v8 ignore next -- unreachable: the route exists only after Service.init built the registry. */
    const renamed = this.devices?.rename(deviceId, name) ?? false
    if (!renamed) {
      refuse(res, 404, 'not found')
      return
    }
    if (!await this.persistDevices()) {
      refuse(res, 500, 'device rename is active in memory but was not persisted; retry')
      return
    }
    writeJson(res, 200, {})
  }

  private emitDeviceChange(): void {
    try {
      /* v8 ignore next -- unreachable: the emitter is wired only after Service.init built the registry. */
      this.ctx.emit('remote/devices/change', this.devices?.snapshotWithExpiry() ?? [])
    } catch (error) {
      // A throwing listener must not abort the proxy request path that fired it.
      this.ctx.logger.error(error)
    }
  }

  /** Publish the phase facts; the pairing URL stays on the HTTP control plane. */
  private emitStatus(): void {
    const status: RemoteStatusBroadcast = {
      phase: this.phase,
      tunnelUrl: this.session?.url ?? null,
      attempt: this.failures,
      nextRetryAt: this.nextRetryAt,
      lastError: this.lastError,
    }
    try {
      this.ctx.emit('remote/status', status)
    } catch (error) {
      // A throwing listener must not abort the tunnel lifecycle that fired it.
      this.ctx.logger.error(error)
    }
  }

  /**
   * Persist the current roster without hiding a failed durable commit.
   * @returns whether the roster reached disk; background callers may only log,
   * while request handlers must turn false into a non-success response.
   */
  private async persistDevices(): Promise<boolean> {
    try {
      await this.devices?.persist()
      return true
    } catch (error) {
      /* v8 ignore next -- unreachable: fs rejections are always Error instances. */
      this.ctx.logger.error('remote-access: could not persist the device registry: %s', error instanceof Error ? error.message : String(error))
      return false
    }
  }

  /**
   * Close one tunnel session while preserving the stop operation's other outcome.
   * @param session - session to close, if one was open.
   * @returns whether no live child remains awaiting a failed close.
   */
  private async closeSession(session: RemoteTunnelSession | undefined): Promise<boolean> {
    try {
      await session?.close()
      return true
    } catch (error) {
      this.ctx.logger.error('remote-access: could not close the remote tunnel: %s', error instanceof Error ? error.message : String(error))
      return false
    }
  }
}

/** Answer one control-plane refusal with a short plain-text body. */
function refuse(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' })
  res.end(body)
}

/** Answer one control-plane success with a JSON document. */
function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

export default RemoteAccess
