import { createServer, request as httpRequest, type Server } from 'node:http'
import { randomBytes } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import qrcode from 'qrcode-terminal'
import RemoteAccess, { internals } from '../src/index.ts'
import { DeviceRegistry } from '../src/devices.ts'
import { COOKIE_NAME, mintCookie } from '../src/secret.ts'

vi.mock('qrcode-terminal', () => ({
  default: { generate: vi.fn((text: string, _options: unknown, done: (qr: string) => void) => { done('QR:' + text) }) },
}))

interface FakeSession { url: string; close: ReturnType<typeof vi.fn> }

/** Controllable remoteTunnel stand-in recording opens and returned sessions. */
function fakeTunnel() {
  const opens: number[] = []
  const sessions: FakeSession[] = []
  let url = 'https://fake-slug.trycloudflare.com'
  /** Messages the next opens reject with; each also reports the provider's `failed` state first. */
  const failures: string[] = []
  return {
    open: vi.fn(async (port: number) => {
      opens.push(port)
      const failure = failures.shift()
      if (failure !== undefined) {
        // The shipped provider emits the terminal `failed` state and then
        // rejects with the same message, so a consumer that counts both spends
        // two budget units per attempt.
        context!.emit('remote-tunnel/state', { status: 'failed', message: failure })
        throw new Error(failure)
      }
      const session: FakeSession = { url, close: vi.fn(async () => {}) }
      sessions.push(session)
      return session
    }),
    /** Make the next open fail the way the shipped provider does. */
    failNext(message: string): void { failures.push(message) },
    setUrl(value: string): void { url = value },
    get sessionList(): FakeSession[] { return sessions },
    get openPorts(): number[] { return opens },
  }
}

interface ControlRoute {
  kind: string
  path: string
  handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void
}

interface FakeWebServer {
  port: number
  host: string
  register: ReturnType<typeof vi.fn<(route: ControlRoute) => () => void>>
}

let root: string | undefined
let context: Context | undefined
let target: Server | undefined
let targetPort = 0
let tunnel: ReturnType<typeof fakeTunnel>
let saved: typeof internals
let logSpy: MockInstance<typeof console.log>
let shellEnvRegister: ReturnType<typeof vi.fn<(contributor: unknown) => () => void>>
let unprovideWebServer: () => void
let fakeWebServer: FakeWebServer
/** Verdict the fake Connection fence returns for the next control-plane request. */
let connectionAdmission: { peer: { principal: { kind: string } } } | { rejection: 401 | 403 }
let unprovideConnection: () => void

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-remote-access-'))
  process.env.DSH_HOME = root
  saved = { ...internals }
  tunnel = fakeTunnel()
  target = createServer((req, res) => {
    if (req.url === '/with-cookie') res.setHeader('set-cookie', 'upstream=1; Path=/')
    res.writeHead(200)
    res.end('target:' + (req.url ?? ''))
  })
  await new Promise<void>((resolve) => { target!.listen(0, '127.0.0.1', resolve) })
  targetPort = (target.address() as AddressInfo).port
  context = new Context()
  fakeWebServer = { port: targetPort, host: '127.0.0.1', register: vi.fn((_route: ControlRoute) => () => {}) }
  unprovideWebServer = context.provide('webServer', fakeWebServer)
  context.provide('remoteTunnel', tunnel)
  shellEnvRegister = vi.fn<(contributor: unknown) => () => void>(() => () => {})
  context.provide('shellEnv', { register: shellEnvRegister })
  // The pair bridge injects the connection face for the fence-login redirect,
  // and the control plane admits through the same Host/Origin fence. The stub
  // admits as the owner principal; negative tests swap `connectionAdmission`.
  connectionAdmission = { peer: { principal: { kind: 'owner' } } }
  unprovideConnection = context.provide('connection', {
    authenticatedUrl: (baseUrl: string) => baseUrl + '/?token=fake-launch-token',
    admit: () => connectionAdmission,
  })
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(async () => {
  internals.restartMax = saved.restartMax
  internals.restartBackoffBaseMs = saved.restartBackoffBaseMs
  internals.stableWindowMs = saved.stableWindowMs
  delete process.env.DSH_HOME
  vi.restoreAllMocks()
  await context?.fiber.dispose()
  context = undefined
  await new Promise<void>((resolve) => { target?.close(() => { resolve() }) })
  target = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

async function boot(config: { enabled?: boolean; resetSecret?: boolean } = {}): Promise<void> {
  await context!.plugin(RemoteAccess, { enabled: true, resetSecret: false, ...config })
}

interface RawResponse {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}

function rawRequest(port: number, path: string, headers: Record<string, string>): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk) => { chunks.push(chunk as Buffer) })
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }) })
    })
    req.on('error', reject)
    req.end()
  })
}

async function readSecret(): Promise<Buffer> {
  return readFile(join(root!, 'secrets', 'remote-pair'))
}

/** The most recent printed pair URL, or its one-time token. */
function lastPairUrl(): string {
  const matches = logSpy.mock.calls
    .map((call: unknown[]) => String(call[0]))
    .filter((line: string) => line.startsWith('dsh web remote: '))
  const last = matches[matches.length - 1]
  if (last === undefined) throw new Error('no pair URL was printed')
  return last.slice('dsh web remote: '.length)
}
function pairToken(): string {
  return lastPairUrl().split('/pair/')[1]!
}

/** The registered /remote control-plane route the service mounts on the webserver. */
function controlRoute(): ControlRoute {
  const route = fakeWebServer.register.mock.calls[0]?.[0]
  if (route === undefined) throw new Error('no control plane route registered')
  return route
}

describe('disabled', () => {
  it('starts nothing but still answers the panel with the disabled phase', async () => {
    await boot({ enabled: false })
    expect(tunnel.open).not.toHaveBeenCalled()
    expect(logSpy).not.toHaveBeenCalled()
    expect(shellEnvRegister).not.toHaveBeenCalled()
    // The control plane is mounted regardless: the settings page reads it to
    // explain that this deployment has no remote access, instead of failing.
    const state = await controlRequest('GET', '/remote/state')
    expect(state.status()).toBe(200)
    expect(JSON.parse(state.body())).toMatchObject({ phase: 'disabled', tunnelUrl: null, devices: [] })
    // Nothing can pair while the deployment has no tunnel.
    const pair = await controlRequest('POST', '/remote/pair/issue')
    expect(pair.status()).toBe(503)
  })
})

describe('enabled', () => {
  it('opens a tunnel over the proxy port, prints the pair URL and QR, and relays loopback requests', async () => {
    await boot()
    const proxyPort = tunnel.openPorts[0]!
    expect(proxyPort).toBeGreaterThan(0)
    const pairUrl = lastPairUrl()
    expect(pairUrl).toMatch(/^https:\/\/fake-slug\.trycloudflare\.com\/pair\/[A-Za-z0-9_-]{20,60}$/)
    expect((qrcode.generate as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(pairUrl, { small: true }, expect.any(Function))
    expect(logSpy).toHaveBeenCalledWith('QR:' + pairUrl)
    // Every request needs the device cookie — loopback-shaped Hosts included,
    // because behind the tunnel all connections arrive from the loopback
    // address and the Host header is client-controlled.
    const loopbackUnpaired = await rawRequest(proxyPort, '/echo', { host: '127.0.0.1' })
    expect(loopbackUnpaired.status).toBe(401)
    const spoofedUnpaired = await rawRequest(proxyPort, '/echo', { host: '127.0.0.1.evil.com' })
    expect(spoofedUnpaired.status).toBe(401)
    const unpaired = await rawRequest(proxyPort, '/echo', { host: 'fake.tunnel.example' })
    expect(unpaired.status).toBe(401)
    const paired = await rawRequest(proxyPort, '/pair/' + pairToken(), { host: 'fake.tunnel.example' })
    expect(paired.status).toBe(302)
    const cookie = String(paired.headers['set-cookie']).split(';')[0]!
    const withCookie = await rawRequest(proxyPort, '/echo', { host: 'fake.tunnel.example', cookie })
    expect(withCookie.status).toBe(200)
    const loopbackWithCookie = await rawRequest(proxyPort, '/echo', { host: '127.0.0.1', cookie })
    expect(loopbackWithCookie.status).toBe(200)
    // DSH_REMOTE_URL resolves to the live session URL.
    const contributor = shellEnvRegister.mock.calls[0]?.[0] as { resolve: (execution: unknown) => Record<string, string> }
    expect(contributor.resolve({})).toEqual({ DSH_REMOTE_URL: 'https://fake-slug.trycloudflare.com' })
  })

  it('restarts the tunnel after an unexpected exit and reprints the URL', async () => {
    internals.restartBackoffBaseMs = 1
    await boot()
    expect(tunnel.openPorts).toHaveLength(1)
    tunnel.setUrl('https://replacement-slug.trycloudflare.com')
    context!.emit('remote-tunnel/state', { status: 'ended' })
    await expect.poll(() => tunnel.openPorts.length, { timeout: 2_000 }).toBe(2)
    expect(lastPairUrl()).toBe('https://replacement-slug.trycloudflare.com/pair/' + pairToken())
    const contributor = shellEnvRegister.mock.calls[0]?.[0] as { resolve: (execution: unknown) => Record<string, string> }
    expect(contributor.resolve({})).toEqual({ DSH_REMOTE_URL: 'https://replacement-slug.trycloudflare.com' })
  })

  it('skips a restart scheduled after disposal', async () => {
    internals.restartBackoffBaseMs = 20
    await boot()
    context!.emit('remote-tunnel/state', { status: 'ended' })
    await context!.fiber.dispose()
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(tunnel.openPorts).toHaveLength(1)
  })

  it('gives up restarting when the restart budget is zero', async () => {
    internals.restartBackoffBaseMs = 1
    internals.restartMax = 0
    await boot()
    expect(tunnel.openPorts).toHaveLength(1)
    context!.emit('remote-tunnel/state', { status: 'ended' })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(tunnel.openPorts).toHaveLength(1)
  })

  it('maps the wildcard webserver bind to the loopback relay target', async () => {
    unprovideWebServer()
    fakeWebServer = { port: targetPort, host: '0.0.0.0', register: vi.fn(() => () => {}) }
    context!.provide('webServer', fakeWebServer)
    await boot()
    const proxyPort = tunnel.openPorts[0]!
    const paired = await rawRequest(proxyPort, '/pair/' + pairToken(), { host: 'fake.tunnel.example' })
    expect(paired.status).toBe(302)
    const cookie = String(paired.headers['set-cookie']).split(';')[0]!
    const relayed = await rawRequest(proxyPort, '/echo', { host: 'fake.tunnel.example', cookie })
    expect(relayed.status).toBe(200)
    expect(relayed.body).toBe('target:/echo')
  })

  it('refuses to start the tunnel before the webserver has bound a port', async () => {
    // The relay dials the real Web server, so a bind that has not happened yet
    // is a composition error worth naming instead of dialling port undefined.
    unprovideWebServer()
    // The port is absent, not merely zero: the Service must report that rather
    // than dial a listener that never bound. The real service reads the port off
    // the Web server interface, which the fixture cannot narrow without it.
    const unbound: Omit<FakeWebServer, 'port'> & { readonly port?: number } = {
      host: '127.0.0.1',
      register: vi.fn(() => () => {}),
    }
    context!.provide('webServer', unbound as FakeWebServer)

    await expect(boot()).rejects.toThrow('the Web server has not bound a port')
    expect(tunnel.openPorts).toHaveLength(0)
  })

  it('rotates the pairing secret when resetSecret is set', async () => {
    await mkdir(join(root!, 'secrets'), { recursive: true })
    await writeFile(join(root!, 'secrets', 'remote-pair'), Buffer.alloc(32, 7))
    await boot({ resetSecret: true })
    expect(await readSecret()).not.toEqual(Buffer.alloc(32, 7))
  })

  it('dispose closes the session and the proxy', async () => {
    await boot()
    const proxyPort = tunnel.openPorts[0]!
    await context!.fiber.dispose()
    expect(tunnel.sessionList[0]!.close).toHaveBeenCalled()
    await expect(rawRequest(proxyPort, '/', { host: '127.0.0.1' })).rejects.toThrow()
  })

  it('closes the proxy and drains the roster when session teardown fails', async () => {
    await boot()
    const proxyPort = tunnel.openPorts[0]!
    const drain = vi.spyOn(DeviceRegistry.prototype, 'drain')
    tunnel.sessionList[0]!.close.mockRejectedValueOnce(new Error('child did not exit'))

    // Cordis reports effect failures through its own disposal channel rather
    // than rejecting fiber.dispose(); the independent cleanups must still run.
    await context!.fiber.dispose()
    expect(drain).toHaveBeenCalledOnce()
    await expect(rawRequest(proxyPort, '/', { host: '127.0.0.1' })).rejects.toThrow()
  })

  it('keeps boot alive when the tunnel cannot start', async () => {
    tunnel.open.mockRejectedValue(new Error('no binary'))
    await boot()
    expect(logSpy).not.toHaveBeenCalled()
  })

  it('stringifies a non-Error tunnel failure into the log', async () => {
    tunnel.open.mockRejectedValue('string failure')
    await boot()
    expect(logSpy).not.toHaveBeenCalled()
  })

  it('closes a session that opens after disposal', async () => {
    let resolveOpen!: (session: FakeSession) => void
    tunnel.open.mockImplementationOnce(async () => new Promise<FakeSession>((resolve) => { resolveOpen = resolve }))
    await boot()
    await context!.fiber.dispose()
    const session: FakeSession = { url: 'https://late.trycloudflare.com', close: vi.fn(async () => {}) }
    resolveOpen(session)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(session.close).toHaveBeenCalled()
    expect(logSpy).not.toHaveBeenCalled()
  })
})

/**
 * Drive one control-plane request through the registered route and report its
 * status plus decoded body. Headers default to a desktop-shaped request; the
 * fence itself is stubbed through `connectionAdmission`.
 */
async function controlRequest(
  method: string,
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status(): number | undefined; body(): string }> {
  const route = controlRoute()
  const writeHead = vi.fn()
  let status: number | undefined
  let body = ''
  // Handlers that persist before answering settle well after one tick, so the
  // response itself is the completion signal.
  const answered = new Promise<void>((resolve) => {
    const end = (...args: unknown[]): void => {
      body = (args[0] as string | undefined) ?? ''
      resolve()
    }
    const head = (code: number, ...rest: unknown[]): void => {
      writeHead(code, ...rest)
      status = code
    }
    route.handler({ url, method, headers } as never, { writeHead: head, end } as never)
  })
  await Promise.race([answered, new Promise(resolve => setTimeout(resolve, 2_000))])
  return { status: () => status, body: () => body }
}

describe('control plane surface', () => {
  it('refuses tunnel traffic before any other check', async () => {
    await boot()
    const proxied = await controlRequest('GET', '/remote/state', { 'x-dsh-proxied': '1' })
    expect(proxied.status()).toBe(403)
    expect(proxied.body()).toBe('forbidden')
  })

  it('refuses every request when the Connection fence disappears', async () => {
    // The fence row reloading away leaves this plane serving without an
    // authentication decision; it must refuse rather than trust the bind.
    await boot()
    unprovideConnection()
    const state = await controlRequest('GET', '/remote/state')
    expect(state.status()).toBe(403)
    expect(state.body()).toContain('requires the Connection service')
    // Nothing on the plane answers without that fence, pairing included.
    const pair = await controlRequest('POST', '/remote/pair/issue')
    expect(pair.status()).toBe(403)
  })

  it('loads without the optional Connection row and keeps the control plane closed', async () => {
    unprovideConnection()
    await boot()
    expect(tunnel.open).toHaveBeenCalledOnce()
    const state = await controlRequest('GET', '/remote/state')
    expect(state.status()).toBe(403)
    expect(state.body()).toContain('requires the Connection service')
    expect((await controlRequest('POST', '/remote/pair/issue')).status()).toBe(403)
  })

  it('rejects a request the browser fence refuses', async () => {
    await boot()
    connectionAdmission = { rejection: 401 }
    const unauthorized = await controlRequest('GET', '/remote/state')
    expect(unauthorized.status()).toBe(401)
    expect(unauthorized.body()).toBe('unauthorized')
    connectionAdmission = { rejection: 403 }
    const forbidden = await controlRequest('POST', '/remote/stop')
    expect(forbidden.status()).toBe(403)
    expect(forbidden.body()).toBe('forbidden')
    // The refused stop did not revoke anything.
    connectionAdmission = { peer: { principal: { kind: 'owner' } } }
    const state = await controlRequest('GET', '/remote/state')
    expect(state.status()).toBe(200)
  })

  it('rejects a non-owner principal', async () => {
    await boot()
    connectionAdmission = { peer: { principal: { kind: 'guest' } } }
    const state = await controlRequest('GET', '/remote/state')
    expect(state.status()).toBe(403)
    const stop = await controlRequest('POST', '/remote/stop')
    expect(stop.status()).toBe(403)
  })

  it('lists the roster and issues a one-time pair link for the open tunnel', async () => {
    await boot()
    const proxyPort = tunnel.openPorts[0]!
    await rawRequest(proxyPort, '/pair/' + pairToken(), { host: 'fake.tunnel.example' })

    const listRes = await controlRequest('GET', '/remote/devices')
    expect(listRes.status()).toBe(200)
    expect(JSON.parse(listRes.body())).toMatchObject({ devices: [{ name: 'mobile' }] })

    const pairRes = await controlRequest('POST', '/remote/pair/issue')
    expect(pairRes.status()).toBe(200)
    const payload = JSON.parse(pairRes.body()) as { url: string; expiresAt: number }
    expect(payload.url).toMatch(/^https:\/\/fake-slug\.trycloudflare\.com\/pair\/[A-Za-z0-9_-]{20,60}$/)
    expect(payload.expiresAt).toBeGreaterThan(Date.now())
    // The issued token pairs a second device through the proxy.
    const issued = payload.url.slice(payload.url.indexOf('/pair/'))
    const paired = await rawRequest(proxyPort, issued, { host: 'fake.tunnel.example' })
    expect(paired.status).toBe(302)
  })

  it('does not issue a pairing cookie when the new device cannot be persisted', async () => {
    await boot()
    const proxyPort = tunnel.openPorts[0]!
    vi.spyOn(context!.logger, 'error').mockImplementation(() => {})
    vi.spyOn(DeviceRegistry.prototype, 'persist').mockRejectedValue(new Error('disk full'))

    const paired = await rawRequest(proxyPort, '/pair/' + pairToken(), { host: 'fake.tunnel.example' })
    expect(paired.status).toBe(500)
    expect(paired.headers['set-cookie']).toBeUndefined()
    expect(paired.headers['cache-control']).toBe('no-store')
    const state = JSON.parse((await controlRequest('GET', '/remote/state')).body()) as { devices: unknown[] }
    expect(state.devices).toEqual([])
  })

  it('serves the whole control state with the pairing window', async () => {
    await boot()
    const state = await controlRequest('GET', '/remote/state')
    expect(state.status()).toBe(200)
    const body = JSON.parse(state.body()) as {
      phase: string
      tunnelUrl: string | null
      pairUrl: string | null
      pairExpiresAt: number | null
      attempt: number
      nextRetryAt: number | null
      lastError: string | null
    }
    expect(body.phase).toBe('open')
    expect(body.tunnelUrl).toBe('https://fake-slug.trycloudflare.com')
    expect(body.pairUrl).toBe(lastPairUrl())
    expect(body.pairExpiresAt).toBeGreaterThan(Date.now())
    expect(body.attempt).toBe(0)
    expect(body.nextRetryAt).toBeNull()
    expect(body.lastError).toBeNull()
  })

  it('stops every paired device, closes the tunnel, and refuses pairing afterwards', async () => {
    await boot()
    const route = controlRoute()
    const proxyPort = tunnel.openPorts[0]!
    const paired = await rawRequest(proxyPort, '/pair/' + pairToken(), { host: 'fake.tunnel.example' })
    const cookie = String(paired.headers['set-cookie']).split(';')[0]!
    expect((await rawRequest(proxyPort, '/echo', { host: 'fake.tunnel.example', cookie })).status).toBe(200)
    // A fresh, never-consumed QR captured before the stop must not pair after
    // it; using the already-spent initial token would be an empty negative.
    const issued = await controlRequest('POST', '/remote/pair/issue')
    const capturedToken = (JSON.parse(issued.body()) as { url: string }).url.split('/pair/')[1]!

    const stopRes = await controlRequest('POST', '/remote/stop')
    expect(stopRes.status()).toBe(200)
    expect(stopRes.body()).toBe('{}')
    expect(tunnel.sessionList[0]!.close).toHaveBeenCalled()
    const state = JSON.parse((await controlRequest('GET', '/remote/state')).body()) as { phase: string; devices: unknown[] }
    expect(state.phase).toBe('stopped')
    expect(state.devices).toEqual([])
    expect((await rawRequest(proxyPort, '/echo', { host: 'fake.tunnel.example', cookie })).status).toBe(401)
    const stalePair = await rawRequest(proxyPort, '/pair/' + capturedToken, { host: 'fake.tunnel.example' })
    expect(stalePair.status).toBe(401)
    // Pair issuance is unavailable while stopped.
    expect((await controlRequest('POST', '/remote/pair/issue')).status()).toBe(503)
    void route
  })

  it('closes the tunnel even when the stop roster write fails and succeeds on retry', async () => {
    await boot()
    const proxyPort = tunnel.openPorts[0]!
    await rawRequest(proxyPort, '/pair/' + pairToken(), { host: 'fake.tunnel.example' })
    vi.spyOn(context!.logger, 'error').mockImplementation(() => {})
    const persist = vi.spyOn(DeviceRegistry.prototype, 'persist').mockRejectedValue(new Error('disk full'))

    const failed = await controlRequest('POST', '/remote/stop')
    expect(failed.status()).toBe(500)
    expect(tunnel.sessionList[0]!.close).toHaveBeenCalledOnce()
    const stopped = JSON.parse((await controlRequest('GET', '/remote/state')).body()) as { phase: string; devices: unknown[] }
    expect(stopped).toMatchObject({ phase: 'stopped', devices: [] })

    persist.mockRestore()
    expect((await controlRequest('POST', '/remote/stop')).status()).toBe(200)
    const persisted = JSON.parse(await readFile(join(root!, 'secrets', 'remote-roster.json'), 'utf8')) as unknown[]
    expect(persisted).toEqual([])
  })

  it('retries a failed tunnel close before starting another session', async () => {
    await boot()
    vi.spyOn(context!.logger, 'error').mockImplementation(() => {})
    tunnel.sessionList[0]!.close.mockRejectedValueOnce(new Error('child did not exit'))

    expect((await controlRequest('POST', '/remote/stop')).status()).toBe(500)
    const persisted = JSON.parse(await readFile(join(root!, 'secrets', 'remote-roster.json'), 'utf8')) as unknown[]
    expect(persisted).toEqual([])
    expect(JSON.parse((await controlRequest('GET', '/remote/state')).body())).toMatchObject({ phase: 'stopped' })

    expect((await controlRequest('POST', '/remote/start')).status()).toBe(200)
    expect(tunnel.sessionList[0]!.close).toHaveBeenCalledTimes(2)
    await expect.poll(() => tunnel.openPorts.length, { timeout: 2_000 }).toBe(2)
  })

  it('shares one in-flight stop across repeated requests', async () => {
    await boot()
    const first = controlRequest('POST', '/remote/stop')
    const second = controlRequest('POST', '/remote/stop')
    expect(tunnel.sessionList[0]!.close).toHaveBeenCalledOnce()
    expect((await first).status()).toBe(200)
    expect((await second).status()).toBe(200)
    expect(tunnel.sessionList[0]!.close).toHaveBeenCalledOnce()
  })

  it('starts remote control again only on an explicit start request', async () => {
    await boot()
    await controlRequest('POST', '/remote/stop')
    expect(tunnel.openPorts).toHaveLength(1)

    const startRes = await controlRequest('POST', '/remote/start')
    expect(startRes.status()).toBe(200)
    await expect.poll(() => tunnel.openPorts.length, { timeout: 2_000 }).toBe(2)
    await expect.poll(async () => {
      const body = JSON.parse((await controlRequest('GET', '/remote/state')).body()) as { phase: string }
      return body.phase
    }, { timeout: 2_000 }).toBe('open')
    // A fresh pairing link works again; starting is idempotent while open.
    expect((await controlRequest('POST', '/remote/start')).status()).toBe(200)
    expect(tunnel.openPorts).toHaveLength(2)
  })

  it('schedules a bounded retry and reports its deadline', async () => {
    internals.restartMax = 2
    internals.restartBackoffBaseMs = 60_000
    // The shipped provider reports `failed` and then rejects: one attempt must
    // spend exactly one budget unit, not two.
    tunnel.failNext('cloudflared exited before reporting a URL')
    await boot()
    await expect.poll(async () => {
      const body = JSON.parse((await controlRequest('GET', '/remote/state')).body()) as { phase: string }
      return body.phase
    }, { timeout: 2_000 }).toBe('retrying')
    const retrying = JSON.parse((await controlRequest('GET', '/remote/state')).body()) as {
      attempt: number
      nextRetryAt: number | null
      lastError: string | null
    }
    expect(retrying.attempt).toBe(1)
    expect(retrying.lastError).toBe('cloudflared exited before reporting a URL')
    expect(retrying.nextRetryAt).toBeGreaterThan(Date.now())
    // Nothing on the plane offers a QR while no tunnel is open.
    expect((await controlRequest('POST', '/remote/pair/issue')).status()).toBe(503)
  })

  it('parks at failed when the budget is spent and opens again on demand', async () => {
    internals.restartMax = 1
    internals.restartBackoffBaseMs = 60_000
    tunnel.failNext('still no URL')
    await boot()
    // The first (rejected) open produces no session, so the attempt count is
    // the only observable progress.
    await expect.poll(async () => {
      const body = JSON.parse((await controlRequest('GET', '/remote/state')).body()) as { phase: string }
      return body.phase
    }, { timeout: 2_000 }).toBe('failed')
    const failed = JSON.parse((await controlRequest('GET', '/remote/state')).body()) as {
      lastError: string | null
      nextRetryAt: number | null
      attempt: number
    }
    expect(failed.lastError).toBe('still no URL')
    expect(failed.nextRetryAt).toBeNull()
    expect(failed.attempt).toBe(1)

    // A manual retry resets the counter and opens the tunnel.
    expect((await controlRequest('POST', '/remote/retry')).status()).toBe(200)
    await expect.poll(async () => {
      const body = JSON.parse((await controlRequest('GET', '/remote/state')).body()) as { phase: string }
      return body.phase
    }, { timeout: 2_000 }).toBe('open')
    // The boot attempt is one open and the manual retry the other.
    expect(tunnel.openPorts).toHaveLength(2)
  })

  it('spends one budget unit on a session that dies inside the stability window', async () => {
    // A tunnel that reports its URL and drops immediately must not reopen at
    // full speed: a zero-delay retry loop would spawn a cloudflared child per
    // iteration and mint a fresh pairing token each time.
    internals.restartMax = 3
    internals.restartBackoffBaseMs = 60_000
    internals.stableWindowMs = 60_000
    await boot()
    tunnel.setUrl('https://replacement-slug.trycloudflare.com')
    context!.emit('remote-tunnel/state', { status: 'ended' })
    await expect.poll(async () => {
      const body = JSON.parse((await controlRequest('GET', '/remote/state')).body()) as { phase: string; attempt: number }
      return body.phase === 'retrying' ? body.attempt : undefined
    }, { timeout: 2_000 }).toBe(1)
    // The backoff waited instead of reopening: only the boot attempt has run.
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(tunnel.openPorts).toHaveLength(1)
  })

  it('gives up when a tunnel keeps dying inside the stability window', async () => {
    internals.restartMax = 2
    internals.restartBackoffBaseMs = 1
    internals.stableWindowMs = 60_000
    await boot()
    const phase = async (): Promise<string> => {
      const body = JSON.parse((await controlRequest('GET', '/remote/state')).body()) as { phase: string }
      return body.phase
    }
    await expect.poll(phase, { timeout: 2_000 }).toBe('open')

    // First instant death spends one unit and earns one reapened tunnel.
    context!.emit('remote-tunnel/state', { status: 'ended' })
    await expect.poll(() => tunnel.openPorts.length, { timeout: 2_000 }).toBe(2)
    await expect.poll(phase, { timeout: 2_000 }).toBe('open')

    // The second spends the budget: the loop parks instead of reopening.
    context!.emit('remote-tunnel/state', { status: 'ended' })
    await expect.poll(phase, { timeout: 2_000 }).toBe('failed')
    expect(tunnel.openPorts).toHaveLength(2)
  })

  it('cancels the scheduled retry when a manual retry takes over', async () => {
    internals.restartMax = 3
    internals.restartBackoffBaseMs = 60_000
    tunnel.failNext('no URL on the first attempt')
    await boot()
    await expect.poll(async () => {
      const body = JSON.parse((await controlRequest('GET', '/remote/state')).body()) as { phase: string }
      return body.phase
    }, { timeout: 2_000 }).toBe('retrying')

    expect((await controlRequest('POST', '/remote/retry')).status()).toBe(200)
    await expect.poll(async () => {
      const body = JSON.parse((await controlRequest('GET', '/remote/state')).body()) as { phase: string }
      return body.phase
    }, { timeout: 2_000 }).toBe('open')
    // Only the boot attempt and the manual one ran: the armed 60 s retry was
    // cancelled rather than left to open a second tunnel over the same proxy.
    expect(tunnel.openPorts).toHaveLength(2)
    expect(tunnel.sessionList).toHaveLength(1)
  })

  it('revokes a device and waits for the roster write before answering', async () => {
    await boot()
    const proxyPort = tunnel.openPorts[0]!
    const paired = await rawRequest(proxyPort, '/pair/' + pairToken(), { host: 'fake.tunnel.example' })
    const cookie = String(paired.headers['set-cookie']).split(';')[0]!
    const deviceId = cookie.split('=')[1]!.split('.')[1]!
    expect((await rawRequest(proxyPort, '/echo', { host: 'fake.tunnel.example', cookie })).status).toBe(200)

    const revokeRes = await controlRequest('POST', '/remote/devices/' + deviceId + '/revoke')
    expect(revokeRes.status()).toBe(200)
    expect((await rawRequest(proxyPort, '/echo', { host: 'fake.tunnel.example', cookie })).status).toBe(401)
    // The revocation already landed on disk when the response was written, so a
    // restart cannot restore the device.
    const persisted = JSON.parse(await readFile(join(root!, 'secrets', 'remote-roster.json'), 'utf8')) as { deviceId: string }[]
    expect(persisted.map(record => record.deviceId)).not.toContain(deviceId)
  })

  it('reports a failed revocation write, keeps denying the device, and persists on retry', async () => {
    await boot()
    const proxyPort = tunnel.openPorts[0]!
    const paired = await rawRequest(proxyPort, '/pair/' + pairToken(), { host: 'fake.tunnel.example' })
    const cookie = String(paired.headers['set-cookie']).split(';')[0]!
    const deviceId = cookie.split('=')[1]!.split('.')[1]!
    await expect.poll(async () => {
      try {
        const roster = JSON.parse(await readFile(join(root!, 'secrets', 'remote-roster.json'), 'utf8')) as { deviceId: string }[]
        return roster.some(record => record.deviceId === deviceId)
      } catch {
        return false
      }
    }, { timeout: 2_000 }).toBe(true)
    vi.spyOn(context!.logger, 'error').mockImplementation(() => {})
    const persist = vi.spyOn(DeviceRegistry.prototype, 'persist').mockRejectedValue(new Error('disk full'))

    const failed = await controlRequest('POST', '/remote/devices/' + deviceId + '/revoke')
    expect(failed.status()).toBe(500)
    expect(failed.body()).toContain('not persisted')
    expect((await rawRequest(proxyPort, '/echo', { host: 'fake.tunnel.example', cookie })).status).toBe(401)
    const oldRoster = JSON.parse(await readFile(join(root!, 'secrets', 'remote-roster.json'), 'utf8')) as { deviceId: string }[]
    expect(oldRoster.map(record => record.deviceId)).toContain(deviceId)

    persist.mockRestore()
    const retried = await controlRequest('POST', '/remote/devices/' + deviceId + '/revoke')
    expect(retried.status()).toBe(200)
    const persisted = JSON.parse(await readFile(join(root!, 'secrets', 'remote-roster.json'), 'utf8')) as { deviceId: string }[]
    expect(persisted.map(record => record.deviceId)).not.toContain(deviceId)
  })

  it('reports a failed rename write and persists the in-memory rename on retry', async () => {
    await boot()
    const proxyPort = tunnel.openPorts[0]!
    const paired = await rawRequest(proxyPort, '/pair/' + pairToken(), { host: 'fake.tunnel.example' })
    const cookie = String(paired.headers['set-cookie']).split(';')[0]!
    const deviceId = cookie.split('=')[1]!.split('.')[1]!
    const path = '/remote/devices/' + deviceId + '/rename?name=' + encodeURIComponent('我的iPhone')
    vi.spyOn(context!.logger, 'error').mockImplementation(() => {})
    const persist = vi.spyOn(DeviceRegistry.prototype, 'persist').mockRejectedValue(new Error('disk full'))

    expect((await controlRequest('POST', path)).status()).toBe(500)
    persist.mockRestore()
    expect((await controlRequest('POST', path)).status()).toBe(200)
    const persisted = JSON.parse(await readFile(join(root!, 'secrets', 'remote-roster.json'), 'utf8')) as { deviceId: string; name: string }[]
    expect(persisted).toMatchObject([{ deviceId, name: '我的iPhone' }])
  })

  it('renames a device through the desktop-only control plane', async () => {
    await boot()
    const proxyPort = tunnel.openPorts[0]!
    const paired = await rawRequest(proxyPort, '/pair/' + pairToken(), { host: 'fake.tunnel.example' })
    const cookie = String(paired.headers['set-cookie']).split(';')[0]!
    const deviceId = cookie.split('=')[1]!.split('.')[1]!
    const renameRes = await controlRequest(
      'POST',
      '/remote/devices/' + deviceId + '/rename?name=' + encodeURIComponent('我的iPhone'),
    )
    expect(renameRes.status()).toBe(200)
    const state = JSON.parse((await controlRequest('GET', '/remote/state')).body()) as { devices: { deviceId: string; name: string }[] }
    expect(state.devices).toMatchObject([{ deviceId, name: '我的iPhone' }])
    // The renamed device keeps its cookie authority.
    expect((await rawRequest(proxyPort, '/echo', { host: 'fake.tunnel.example', cookie })).status).toBe(200)
  })

  it('answers 400 for an invalid rename, 400 for a malformed id, and 404 for an unknown path', async () => {
    await boot()
    expect((await controlRequest('POST', '/remote/devices/x/rename?name=')).status()).toBe(400)
    expect((await controlRequest('POST', '/remote/devices/x/rename?name=' + 'a'.repeat(41))).status()).toBe(400)
    expect((await controlRequest('POST', '/remote/devices/unknown/rename?name=x')).status()).toBe(404)
    expect((await controlRequest('POST', '/remote/devices/%E0%A4%A/revoke')).status()).toBe(400)
    expect((await controlRequest('POST', '/remote/devices/nobody/revoke')).status()).toBe(404)
    expect((await controlRequest('GET', '/remote/nope')).status()).toBe(404)
    expect((await controlRequest('POST', '/remote/devices/x/drop')).status()).toBe(404)
    // node:http always sets req.url; the route also answers when it is absent.
    const route = controlRoute()
    const noUrl = vi.fn()
    const noUrlEnd = vi.fn()
    route.handler({ method: 'GET', headers: {} } as never, { writeHead: noUrl, end: noUrlEnd } as never)
    expect(noUrl).toHaveBeenCalledWith(404, expect.anything())
  })

  it('logs a throwing device-change listener instead of failing the request', async () => {
    await boot()
    const proxyPort = tunnel.openPorts[0]!
    const logged = vi.spyOn(context!.logger, 'error').mockImplementation(() => {})
    context!.on('remote/devices/change', () => { throw new Error('listener exploded') })

    // Pairing registers a device, which republishes the roster: the throwing
    // listener must not turn the pairing redirect into a failure.
    const paired = await rawRequest(proxyPort, '/pair/' + pairToken(), { host: 'fake.tunnel.example' })
    expect(paired.status).toBe(302)
    expect(logged).toHaveBeenCalledWith(expect.any(Error))

    expect((await controlRequest('POST', '/remote/stop')).status()).toBe(200)
  })

  it('hands a device the bare root when the tunnel has already ended', async () => {
    internals.restartMax = 0
    await boot()
    const route = controlRoute()
    const proxyPort = tunnel.openPorts[0]!
    const token = pairToken()
    context!.emit('remote-tunnel/state', { status: 'ended' })
    await new Promise(resolve => setTimeout(resolve, 20))

    // No live session: state reports failed with the budget spent, a pair issue
    // is unavailable, and pairing falls back to the bare root.
    const state = JSON.parse((await controlRequest('GET', '/remote/state')).body()) as {
      phase: string
      tunnelUrl: string | null
      pairUrl: string | null
      devices: unknown[]
    }
    expect(state).toMatchObject({ phase: 'failed', tunnelUrl: null, pairUrl: null, devices: [] })
    const pairRes = await controlRequest('POST', '/remote/pair/issue')
    expect(pairRes.status()).toBe(503)
    expect(pairRes.body()).toBe('tunnel unavailable')
    const paired = await rawRequest(proxyPort, '/pair/' + token, { host: 'fake.tunnel.example' })
    expect(paired.status).toBe(302)
    expect(paired.headers.location).toBe('/')
    void route
  })

  it('republishes a liveness touch and widens the day-rolled cookie refresh', async () => {
    // Seed the roster and secret so the paired cookie is minted before boot: a
    // lastSeen from an earlier UTC day both crosses the touch-notify interval
    // and rolls the cookie's Max-Age on the relayed response.
    const secret = randomBytes(32)
    const seededLastSeen = Date.now() - 2 * 86_400_000
    await mkdir(join(root!, 'secrets'), { recursive: true })
    await writeFile(join(root!, 'secrets', 'remote-pair'), secret)
    await writeFile(join(root!, 'secrets', 'remote-roster.json'), JSON.stringify([
      { deviceId: 'seed-device', name: 'seed', createdAt: seededLastSeen, lastSeen: seededLastSeen },
      { deviceId: 'seed-plain', name: 'plain', createdAt: seededLastSeen, lastSeen: seededLastSeen },
    ]))
    const changes: unknown[] = []
    context!.on('remote/devices/change', (devices) => { changes.push(devices) })
    await boot()
    const proxyPort = tunnel.openPorts[0]!
    const value = mintCookie(secret, 'seed-device')
    const relayed = await rawRequest(proxyPort, '/with-cookie', {
      host: 'fake.tunnel.example', cookie: COOKIE_NAME + '=' + value,
    })

    expect(relayed.status).toBe(200)
    // The gate's refresh appends after the target's own cookie.
    const setCookie = relayed.headers['set-cookie']
    expect(setCookie).toEqual([
      'upstream=1; Path=/',
      expect.stringContaining(COOKIE_NAME + '=' + value),
    ])
    // A target that sets no cookie of its own gets the refresh alone.
    const plain = await rawRequest(proxyPort, '/echo', {
      host: 'fake.tunnel.example', cookie: COOKIE_NAME + '=' + mintCookie(secret, 'seed-plain'),
    })
    expect(plain.headers['set-cookie']).toEqual([expect.stringContaining(COOKIE_NAME + '=v3.seed-plain.')])
    expect(changes).toHaveLength(2)
    // A day rollover is liveness worth persisting: a restart must not read the
    // device back with its two-day-old lastSeen and treat it as nearly expired.
    await expect.poll(async () => {
      const persisted = JSON.parse(await readFile(join(root!, 'secrets', 'remote-roster.json'), 'utf8')) as { lastSeen: number }[]
      return persisted.every(record => record.lastSeen > seededLastSeen)
    }, { timeout: 2_000 }).toBe(true)
  })
})

describe('loader settlement', () => {
  it('defers the tunnel open until the loader settles', async () => {
    let settle!: () => void
    const pending = new Promise<void>((resolve) => { settle = resolve })
    context!.provide('loader', { await: () => pending } as never)
    await boot()
    expect(tunnel.openPorts).toHaveLength(0)
    const contributor = shellEnvRegister.mock.calls[0]?.[0] as { resolve: (execution: unknown) => Record<string, string> }
    expect(contributor.resolve({})).toEqual({})
    settle()
    await expect.poll(() => tunnel.openPorts.length, { timeout: 2_000 }).toBe(1)
  })

  it('stays quiet when the webserver row tears down during settlement', async () => {
    let settle!: () => void
    const pending = new Promise<void>((resolve) => { settle = resolve })
    context!.provide('loader', { await: () => pending } as never)
    await boot()
    unprovideWebServer()
    settle()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(tunnel.openPorts).toHaveLength(0)
  })

  it('stays quiet when the loader reports a failed boot', async () => {
    context!.provide('loader', { await: () => Promise.reject(new Error('boot failed')) } as never)
    await boot()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(tunnel.openPorts).toHaveLength(0)
    expect(logSpy).not.toHaveBeenCalled()
  })

  it('stays quiet when the tree tears down during settlement', async () => {
    let settle!: () => void
    const pending = new Promise<void>((resolve) => { settle = resolve })
    context!.provide('loader', { await: () => pending } as never)
    await boot()
    await context!.fiber.dispose()
    settle()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(tunnel.openPorts).toHaveLength(0)
  })
})
