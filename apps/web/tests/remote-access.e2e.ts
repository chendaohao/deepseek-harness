// Keyless remote-access lane: the pairing gate, the 401 pairing page, and the
// full browser pairing flow through the fake tunnel fixture — no network, no
// real cloudflared, no model calls.
import { request as httpsRequest } from 'node:https'
import { request as httpRequest } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, vi, type MockInstance } from 'vitest'
import { launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold } from './scaffold.ts'
import { openSettings, saveFailureShot } from './support.ts'

const MODE = webSnapshotMode()
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const FIXTURE_BIN = join(REPO_ROOT, 'apps/web/tests/support/fake-cloudflared.sh')
const FORWARDER = join(REPO_ROOT, 'apps/web/tests/support/fake-cloudflared-forwarder.mjs')
const FAKE_HOST = 'fake-slug.trycloudflare.com'
let fakePort = 0
let fakeControlPort = 0
let fakeOrigin = ''
let fixtureRoot: string | undefined

/** One raw HTTPS request through the fake tunnel with full header control. */
function tunnelRequest(
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest({
      host: '127.0.0.1',
      port: fakePort,
      path,
      method: body === undefined ? 'GET' : 'POST',
      headers,
      rejectUnauthorized: false,
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk) => { chunks.push(chunk as Buffer) })
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }) })
    })
    req.on('error', reject)
    if (body === undefined) req.end()
    else req.end(body)
  })
}

/** One unauthenticated request to the real Host, with raw Host/Origin control. */
function hostRequest(port: number, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      res.resume()
      res.on('end', () => { resolve(res.statusCode ?? 0) })
    })
    req.on('error', reject)
    req.end()
  })
}

/** Actual fixture endpoints, available only after both listeners have bound. */
async function readFixturePorts(path: string): Promise<{ port: number; controlPort: number }> {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    try {
      const ports = JSON.parse(await readFile(path, 'utf8')) as { port: number; controlPort: number }
      if (ports.port > 0 && ports.controlPort > 0) return ports
    } catch {
      // The fixture writes once after both listeners bind; absence is not ready.
    }
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  throw new Error('fixture ports were not published')
}

describe.skipIf(MODE === 'record')('web e2e: remote access pairing', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let logSpy: MockInstance<(message?: unknown, ...args: unknown[]) => void>
  let token: string

  beforeAll(async () => {
    fixtureRoot = await mkdtemp(join(tmpdir(), 'dsh-remote-access-e2e-'))
    const portsPath = join(fixtureRoot, 'fixture-ports.json')
    process.env.DSH_REMOTE_FIXTURE_BIN = FIXTURE_BIN
    process.env.REMOTE_FIXTURE_FORWARDER = FORWARDER
    process.env.REMOTE_FIXTURE_PORT = '0'
    process.env.REMOTE_FIXTURE_CONTROL_PORT = '0'
    process.env.REMOTE_FIXTURE_PORTS_FILE = portsPath
    logSpy = vi.spyOn(console, 'log')
    scaffold = await launchWebScaffold({
      extraOverlayPath: join(REPO_ROOT, 'apps/web/tests/remote-access.overlay.yml'),
    })
    const ports = await readFixturePorts(portsPath)
    fakePort = ports.port
    fakeControlPort = ports.controlPort
    fakeOrigin = 'https://' + FAKE_HOST + ':' + String(fakePort)
    // The printed URL carries the one-time pairing token; wait for the tunnel
    // to open and extract it, exactly as a terminal user would read the QR.
    const logged = (): string[] => logSpy.mock.calls.map(call => String(call[0]))
    const prefix = 'dsh web remote: ' + fakeOrigin + '/pair/'
    const deadline = Date.now() + 15_000
    let pairLine: string | undefined
    while (Date.now() < deadline) {
      pairLine = logged().find(line => line.startsWith(prefix))
      if (pairLine !== undefined) break
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    if (pairLine === undefined) throw new Error('pairing URL was not printed')
    token = pairLine.split('/pair/')[1]!
  }, 120_000)

  afterAll(async () => {
    delete process.env.DSH_REMOTE_FIXTURE_BIN
    delete process.env.REMOTE_FIXTURE_FORWARDER
    delete process.env.REMOTE_FIXTURE_PORT
    delete process.env.REMOTE_FIXTURE_CONTROL_PORT
    delete process.env.REMOTE_FIXTURE_PORTS_FILE
    vi.restoreAllMocks()
    await browser?.close()
    await scaffold?.close()
    if (fixtureRoot !== undefined) await rm(fixtureRoot, { recursive: true, force: true })
    fixtureRoot = undefined
  })

  it('prints the pairing URL line and a QR block on the terminal', async () => {
    const logged = (): string[] => logSpy.mock.calls.map(call => String(call[0]))
    const printedLine = 'dsh web remote: ' + fakeOrigin + '/pair/' + token
    expect(logged().includes(printedLine)).toBe(true)
    expect(logged().some(line => /[█▀▄]{8,}/.test(line))).toBe(true)
  })

  it('applies the real Connection fence to the remote control plane', async () => {
    const owner = await scaffold.hostFetch('/remote/state')
    expect(owner.status).toBe(200)
    expect(await owner.json()).toMatchObject({ phase: 'open' })
    const port = Number(new URL(scaffold.baseUrl).port)

    // The composed Connection service, not a stub, owns these outcomes.
    expect(await hostRequest(port, '/remote/state', { host: '127.0.0.1', cookie: '' })).toBe(401)
    expect(await hostRequest(port, '/remote/state', { host: 'attacker.example' })).toBe(403)
    expect(await hostRequest(port, '/remote/state', { host: '127.0.0.1.evil.com' })).toBe(403)
    expect(await hostRequest(port, '/remote/state', {
      host: '127.0.0.1',
      origin: 'https://attacker.example',
      'sec-fetch-site': 'cross-site',
    })).toBe(403)
  })

  it('answers 401 to unpaired visitors and pairs the browser into the app', async () => {
    browser = await chromium.launch({
      args: [
        '--host-resolver-rules=MAP ' + FAKE_HOST + ' 127.0.0.1',
        // The fixture terminates TLS with a self-signed test certificate; the
        // real tunnel's TLS is what the Secure cookie attribute protects.
        '--ignore-certificate-errors',
      ],
    })
    page = await browser.newPage()
    const pairHeading = (): ReturnType<Page['getByRole']> => page.getByRole('heading', { name: '需要配对' })
    const tripwire = watchConsole(page)
    await page.goto(fakeOrigin + '/', { waitUntil: 'load' })
    try {
      await pairHeading().waitFor({ state: 'visible', timeout: 15_000 })
    } catch (error) {
      await saveFailureShot(page, 'remote-access-step1')
      throw new Error('pair page did not appear; url: ' + page.url() + '; content: ' + (await page.content()).slice(0, 1200), { cause: error })
    }
    // A wrong token stays on the pairing page.
    await page.goto(fakeOrigin + '/pair/AAAA', { waitUntil: 'load' })
    await pairHeading().waitFor({ state: 'visible', timeout: 15_000 })
    // The correct one-time token pairs: 302 to /, then the app boots.
    await page.goto(fakeOrigin + '/pair/' + token, { waitUntil: 'load' })
    try {
      await page.waitForSelector('#root', { timeout: 30_000 })
    } catch (error) {
      await saveFailureShot(page, 'remote-access-pairing')
      throw new Error('app did not boot after pairing; console: ' + JSON.stringify(tripwire) + '; page: ' + (await page.content()).slice(0, 2000), { cause: error })
    }
    expect(await pairHeading().count()).toBe(0)
    const cookies = await browser.contexts()[0]!.cookies(fakeOrigin)
    const session = cookies.find(cookie => cookie.name === 'dsh_remote')
    expect(session).toBeDefined()
    expect(session!.httpOnly).toBe(true)
    expect(session!.secure).toBe(true)
    expect(cookies.some(cookie => cookie.name.startsWith('dsh-auth-'))).toBe(true)
    const cookieHeader = cookies.map(cookie => cookie.name + '=' + cookie.value).join('; ')
    // Even a paired device cannot reach the owner-only control plane through
    // the tunnel; the proxy marker refuses it before browser authentication.
    const control = await tunnelRequest('/remote/state', { host: FAKE_HOST, cookie: 'dsh_remote=' + session!.value })
    expect(control.status).toBe(403)
    // A real RPC round trip through the normalized proxy: the /api fence and
    // the RPC bridge must serve the paired cookie exactly like a local caller.
    const rpc = await tunnelRequest('/api/session/list', {
      host: FAKE_HOST,
      cookie: cookieHeader,
      'content-type': 'application/json',
    }, JSON.stringify({ type: 'client-request', rpcId: 'e2e-rpc-1', method: 'session/list', payload: { args: { _request: {} } } }))
    expect(rpc.status).toBe(200)
    const envelope = JSON.parse(rpc.text) as { type: string; rpcId: string; result: { ok: boolean } }
    expect(envelope.type).toBe('server-response')
    expect(envelope.rpcId).toBe('e2e-rpc-1')
    expect(envelope.result.ok).toBe(true)
  }, 120_000)

  it('refuses spoofed loopback-shaped Hosts without a cookie', async () => {
    // The pairing cookie is the only credential: loopback-shaped Hosts are
    // indistinguishable from remote clients behind the tunnel, so both the
    // literal loopback address and a hostname merely starting with the prefix
    // must answer the pairing page.
    for (const host of ['127.0.0.1', '127.0.0.1.evil.com', '127.evil.com']) {
      const res = await tunnelRequest('/', { host })
      expect(res.status).toBe(401)
      expect(res.text).toContain('需要配对')
    }
  })

  it('reconnects the browser streams automatically after the tunnel drops the sockets', async () => {
    const stats = async (): Promise<{ upgrades: number }> => {
      const response = await fetch('http://127.0.0.1:' + String(fakeControlPort) + '/stats')
      return response.json() as Promise<{ upgrades: number }>
    }
    const before = await stats()
    const tripwire = watchConsole(page)
    // Tunnel-side drop: every live WebSocket pair dies without a close frame
    // reaching the browser — the remote-access failure mode for a phone
    // network switch. The client detects the loss and reopens the required
    // downlink set through the still-healthy tunnel.
    await fetch('http://127.0.0.1:' + String(fakeControlPort) + '/kill', { method: 'POST' })
    await expect.poll(
      () => tripwire.warnings.some(warning => warning.includes('connection lost')),
      { timeout: 20_000 },
    ).toBe(true)
    await expect.poll(async () => (await stats()).upgrades, { timeout: 20_000 }).toBeGreaterThan(before.upgrades)
    expect(tripwire.pageErrors).toEqual([])
  })

  it('renders the owner remote panel without horizontal overflow at 390px', async () => {
    const ownerPage = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'en-US' })
    try {
      await ownerPage.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      await ownerPage.waitForSelector('#root', { timeout: 30_000 })
      await openSettings(ownerPage, 'en')
      const dialog = ownerPage.getByRole('dialog', { name: 'Settings' })
      await dialog.getByRole('button', { name: 'Remote', exact: true }).click()
      await ownerPage.locator('svg').filter({ hasText: 'Pairing QR code' }).waitFor({ timeout: 15_000 })
      await ownerPage.getByText(/Link valid for \d+ more minutes/).waitFor()
      await ownerPage.getByText('A paired device can reach this workspace and run sessions').waitFor()
      expect(await ownerPage.getByRole('button', { name: 'Refresh QR code' }).isEnabled()).toBe(true)
      expect(await ownerPage.getByRole('button', { name: 'Copy link' }).isEnabled()).toBe(true)
      expect(await ownerPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    } catch (error) {
      await saveFailureShot(ownerPage, 'remote-panel-390')
      throw new Error('remote panel did not render: ' + (await ownerPage.locator('body').innerText()).slice(-2400), { cause: error })
    } finally {
      await ownerPage.close()
    }
  }, 60_000)
})
