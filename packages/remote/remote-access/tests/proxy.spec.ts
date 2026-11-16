/**
 * Behavior suite for the reverse proxy: policy gating (401 page and the
 * pair-owned path), header normalization toward the target, HTTP and
 * WebSocket relaying, bad-gateway containment, and teardown quiescence —
 * against real local HTTP/WS servers.
 */

import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { connect, createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from 'node:net'
import { setTimeout as sleepMs } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import WebSocket, { WebSocketServer, type RawData } from 'ws'
import { PAIR_REQUIRED_PAGE, createAccessPolicy, type AccessPolicy } from '../src/policy.ts'
import { DeviceRegistry } from '../src/devices.ts'
import { createRemoteProxy, internals as proxyInternals, type RemoteProxyHandle } from '../src/proxy.ts'

let target: Server | undefined
let targetPort = 0
let proxy: RemoteProxyHandle | undefined
let policy: AccessPolicy
let receivedBodies: string[]
const savedInternals = { ...proxyInternals }

beforeEach(async () => {
  receivedBodies = []
  target = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => { chunks.push(chunk as Buffer) })
    req.on('end', () => {
      if (req.url === '/with-refresh') res.setHeader('set-cookie', 'upstream=1; Path=/')
      res.writeHead(201, { 'content-type': 'application/json', 'x-proxied': 'yes' })
      res.end(JSON.stringify({
        method: req.method,
        url: req.url,
        host: req.headers.host,
        origin: req.headers.origin ?? null,
        secFetchSite: req.headers['sec-fetch-site'] ?? null,
        xProxied: req.headers['x-dsh-proxied'] ?? null,
        cfConnectingIp: req.headers['cf-connecting-ip'] ?? null,
        forwardedFor: req.headers['x-forwarded-for'] ?? null,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
      receivedBodies.push(Buffer.concat(chunks).toString('utf8'))
    })
  })
  await new Promise<void>((resolve) => { target!.listen(0, '127.0.0.1', resolve) })
  targetPort = (target.address() as AddressInfo).port
  policy = { authorize: () => ({ admitted: true }), handlePairing: () => false }
})

afterEach(async () => {
  proxyInternals.maxPayload = savedInternals.maxPayload
  proxyInternals.pendingMaxBytes = savedInternals.pendingMaxBytes
  proxyInternals.backlogMaxBytes = savedInternals.backlogMaxBytes
  proxyInternals.reauthorizeIntervalMs = savedInternals.reauthorizeIntervalMs
  proxyInternals.pongMissMax = savedInternals.pongMissMax
  proxyInternals.deflateLevel = savedInternals.deflateLevel
  proxyInternals.hostHopDeflate = savedInternals.hostHopDeflate
  await proxy?.close()
  proxy = undefined
  if (target !== undefined) {
    await new Promise<void>((resolve) => { target!.close(() => { resolve() }) })
    target = undefined
  }
})

async function startProxy(overrides: Partial<AccessPolicy> = {}): Promise<RemoteProxyHandle> {
  proxy = await createRemoteProxy({ targetPort, policy: { ...policy, ...overrides } })
  return proxy
}

/**
 * Decode one WebSocket message payload as UTF-8 text.
 * @param data - message payload: a Buffer, an ArrayBuffer, or a list of Buffers.
 * @returns the decoded text.
 */
function textOf(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data)).toString('utf8')
  return data.toString('utf8')
}

/** One raw HTTP request with full header control. */
function rawRequest(port: number, path: string, headers: Record<string, string>, body = ''): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: body === '' ? 'GET' : 'POST', headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk) => { chunks.push(chunk as Buffer) })
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }) })
    })
    req.on('error', reject)
    req.end(body)
  })
}

/**
 * One raw socket that completes the WS handshake and then stays silent —
 * never pongs, never closes — the shape of a phone whose OS tore the
 * suspended page's TCP leg without a close frame.
 */
async function silentLeg(port: number, path: string): Promise<Socket> {
  const socket = connect(port, '127.0.0.1')
  await once(socket, 'connect')
  socket.write([
    `GET ${path} HTTP/1.1`,
    'Host: 127.0.0.1',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
    'Sec-WebSocket-Version: 13',
    '\r\n',
  ].join('\r\n'))
  const handshake = await new Promise<string>((resolve) => {
    socket.once('data', (chunk: Buffer) => { resolve(chunk.toString('utf8')) })
  })
  expect(handshake).toContain('101')
  return socket
}

describe('HTTP relaying', () => {
  it('relays method, path, and body, normalizing host, browser-trust headers, and the proxy marker', async () => {
    const proxy = await startProxy()
    const response = await rawRequest(proxy.port, '/api/echo?q=1', {
      host: 'fake.tunnel.example',
      origin: 'https://fake.tunnel.example',
      'sec-fetch-site': 'cross-site',
      'x-extra': 'kept',
      'x-dsh-proxied': 'spoofed',
      'cf-connecting-ip': '111.183.129.23',
      'x-forwarded-for': '111.183.129.23',
    }, 'hello')
    expect(response.status).toBe(201)
    expect(response.headers['x-proxied']).toBe('yes')
    const echoed = JSON.parse(response.body) as Record<string, unknown>
    expect(echoed.method).toBe('POST')
    expect(echoed.url).toBe('/api/echo?q=1')
    expect(echoed.host).toBe('127.0.0.1:' + String(targetPort))
    expect(echoed.origin).toBeNull()
    expect(echoed.secFetchSite).toBeNull()
    // Headers stamped by the tunnel edge describe that hop, not this browser's
    // request; the shared host fences read them as "a proxy stood in between"
    // and refused every plugin route behind them (usage, git-graph, ssh). Only
    // the proxy's own marker may reach the main server.
    expect(echoed.cfConnectingIp).toBeNull()
    expect(echoed.forwardedFor).toBeNull()
    // An inbound marker is stripped and the proxy stamps its own, so the main
    // server can tell tunnel-originated traffic apart from desktop loopback.
    expect(echoed.xProxied).toBe('1')
    expect(echoed.body).toBe('hello')
  })

  it('answers 401 with the pairing page when the policy refuses', async () => {
    const proxy = await startProxy({ authorize: () => ({ admitted: false }) })
    const response = await rawRequest(proxy.port, '/', { host: 'fake.tunnel.example' })
    expect(response.status).toBe(401)
    expect(response.headers['content-type']).toContain('text/html')
    expect(response.body).toBe(PAIR_REQUIRED_PAGE)
  })

  it('appends the gate refresh after the target set-cookie on the relayed response', async () => {
    const refresh = 'dsh_remote=v3.device.mac; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=2592000'
    const proxy = await startProxy({
      authorize: () => ({ admitted: true, cookieRefresh: refresh }),
    })
    const response = await rawRequest(proxy.port, '/with-refresh', { host: 'fake.tunnel.example' })
    expect(response.status).toBe(201)
    expect(response.headers['set-cookie']).toEqual(['upstream=1; Path=/', refresh])
  })

  it('owns pair paths through the policy without forwarding', async () => {
    const proxy = await startProxy({
      authorize: () => ({ admitted: true }),
      handlePairing: (_req, res, pathname) => {
        if (pathname === '/pair/AAAA') {
          res.writeHead(302, { location: '/' })
          res.end()
          return true
        }
        return false
      },
    })
    const response = await rawRequest(proxy.port, '/pair/AAAA', { host: 'fake.tunnel.example' })
    expect(response.status).toBe(302)
    expect(response.headers.location).toBe('/')
  })

  it('answers 502 when the target is down, without crashing', async () => {
    const proxy = await startProxy()
    await new Promise<void>((resolve) => { target!.close(() => { resolve() }) })
    target = undefined
    const response = await rawRequest(proxy.port, '/', { host: 'fake.tunnel.example' })
    expect(response.status).toBe(502)
    expect(response.body).toBe('bad gateway')
  })

  it('destroys the upstream request when the client aborts mid-body', async () => {
    const proxy = await startProxy()
    const socket = connect(proxy.port, '127.0.0.1')
    await once(socket, 'connect')
    socket.write('POST /api HTTP/1.1\r\nHost: fake.tunnel.example\r\nContent-Length: 100\r\n\r\npartial')
    await sleepMs(50)
    socket.destroy()
    await sleepMs(50)
    expect(receivedBodies).toEqual([])
  })

  it('answers 400 when the policy throws a non-Error', async () => {
    const proxy = await startProxy({ handlePairing: () => { throw 'boom' } })
    const response = await rawRequest(proxy.port, '/pair/x', { host: 'fake.tunnel.example' })
    expect(response.status).toBe(400)
    expect(response.body).toContain('boom')
  })

  it('relays to the configured target host', async () => {
    // A second target on 127.0.0.2 proves the relay honors targetHost instead
    // of always connecting to 127.0.0.1.
    const second = createServer((_req, res) => { res.writeHead(200); res.end('second-target') })
    await new Promise<void>((resolve) => { second.listen(0, '127.0.0.2', resolve) })
    try {
      const secondPort = (second.address() as AddressInfo).port
      await proxy?.close()
      proxy = await createRemoteProxy({ targetPort: secondPort, targetHost: '127.0.0.2', policy })
      const response = await rawRequest(proxy.port, '/', { host: 'fake.tunnel.example' })
      expect(response.status).toBe(200)
      expect(response.body).toBe('second-target')
    } finally {
      await new Promise<void>((resolve) => { second.close(() => { resolve() }) })
    }
  })

  it('brackets an IPv6 target literal in the Host header', async () => {
    const second = createServer((req, res) => { res.writeHead(200); res.end(String(req.headers.host)) })
    await new Promise<void>((resolve) => { second.listen(0, '::1', resolve) })
    try {
      const secondPort = (second.address() as AddressInfo).port
      await proxy?.close()
      proxy = await createRemoteProxy({ targetPort: secondPort, targetHost: '::1', policy })
      const response = await rawRequest(proxy.port, '/', { host: 'fake.tunnel.example' })
      // `::1:3080` is not an authority; `[::1]:3080` is.
      expect(response.body).toBe('[::1]:' + String(secondPort))
    } finally {
      await new Promise<void>((resolve) => { second.close(() => { resolve() }) })
    }
  })

  it('strips an interface zone from the target address', async () => {
    const second = createServer((req, res) => { res.writeHead(200); res.end(String(req.headers.host)) })
    await new Promise<void>((resolve) => { second.listen(0, '::1', resolve) })
    try {
      const secondPort = (second.address() as AddressInfo).port
      await proxy?.close()
      // A zone id names an interface, not address text: no authority can carry
      // it, and the dial must not try.
      proxy = await createRemoteProxy({ targetPort: secondPort, targetHost: '::1%lo', policy })
      const response = await rawRequest(proxy.port, '/', { host: 'fake.tunnel.example' })
      expect(response.body).toBe('[::1]:' + String(secondPort))
    } finally {
      await new Promise<void>((resolve) => { second.close(() => { resolve() }) })
    }
  })

  it('destroys the response when the policy throws after writing headers', async () => {
    const proxy = await startProxy({
      handlePairing: (_req, res, pathname) => {
        if (pathname === '/pair/x') {
          res.writeHead(200)
          throw new Error('late boom')
        }
        return false
      },
    })
    await expect(rawRequest(proxy.port, '/pair/x', { host: 'fake.tunnel.example' })).rejects.toThrow()
  })

  it('answers 400 for an unparsable request target instead of exiting', async () => {
    const proxy = await startProxy()
    // The node client refuses to send a target that cannot parse, so speak raw HTTP.
    const socket = connect(proxy.port, '127.0.0.1')
    await once(socket, 'connect')
    const response = once(socket, 'data') as Promise<Buffer[]>
    socket.write('GET //[bad HTTP/1.1\r\nHost: fake.tunnel.example\r\n\r\n')
    const [chunk] = await response
    expect(String(chunk)).toContain('400')
    socket.destroy()
  })
})

describe('WebSocket relaying', () => {
  let echoPort = 0
  let wss: WebSocketServer | undefined
  let upgradeRequestHeaders: Record<string, unknown> | undefined

  beforeEach(async () => {
    wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>((resolve) => { wss!.once('listening', resolve) })
    echoPort = (wss.address() as AddressInfo).port
    wss.on('connection', (socket, request) => {
      upgradeRequestHeaders = request.headers
      socket.on('message', (data, isBinary) => { socket.send(data, { binary: isBinary }) })
    })
  })

  afterEach(async () => {
    for (const client of wss?.clients ?? []) client.terminate()
    await new Promise<void>((resolve) => { wss?.close(() => { resolve() }) })
    wss = undefined
  })

  it('relays messages when authorized and rejects the rest with 401', async () => {
    // Point the proxy at the echo server; reuse the policy gate with a cookie-like header.
    await proxy?.close()
    proxy = await createRemoteProxy({
      targetPort: echoPort,
      policy: {
        authorize: req => req.headers['x-authorized'] === 'yes' ? { admitted: true } : { admitted: false },
        handlePairing: () => false,
      },
    })
    const received = new Promise<string>((resolve) => {
      const client = new WebSocket('ws://127.0.0.1:' + String(proxy!.port), { headers: { 'x-authorized': 'yes' } })
      // Delay the frame until the upstream handshake completes, so the relay's open path is deterministic.
      client.on('open', () => { void sleepMs(150).then(() => { client.send('ping') }) })
      client.on('message', (data) => { resolve(textOf(data)); client.close() })
    })
    await expect(received).resolves.toBe('ping')
    const rejected = new Promise<{ code: number }>((resolve) => {
      const client = new WebSocket('ws://127.0.0.1:' + String(proxy!.port))
      client.on('unexpected-response', (_req, res) => { resolve({ code: res.statusCode ?? 0 }) })
      client.on('open', () => { resolve({ code: 101 }) })
    })
    await expect(rejected).resolves.toEqual({ code: 401 })
  })

  it('relays a small frame uncompressed and a large one compressed on the same socket', async () => {
    for (const client of wss?.clients ?? []) client.terminate()
    await new Promise<void>((resolve) => { wss?.close(() => { resolve() }) })
    wss = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: { threshold: 0 } })
    await new Promise<void>((resolve) => { wss!.once('listening', resolve) })
    echoPort = (wss.address() as AddressInfo).port
    const small = JSON.stringify({ type: 'assistant-stream', t: 'a' })
    const large = JSON.stringify({ type: 'assistant-stream', text: 'remote-access-'.repeat(8_192) })
    // The frames are distinguished by content length so one read can assert
    // both decisions without depending on socket timing.
    wss.on('connection', (socket) => {
      socket.send(small)
      socket.send(large)
    })
    await proxy?.close()
    proxy = await createRemoteProxy({
      targetPort: echoPort,
      policy: { authorize: () => ({ admitted: true }), handlePairing: () => false },
    })

    const frames = await readFrames(proxy.port, 2)
    expect(Buffer.byteLength(small)).toBeLessThan(1_024)
    expect(frames[0]!.compressed).toBe(false)
    expect(frames[0]!.payloadBytes).toBe(Buffer.byteLength(small))
    // A small frame earns nothing from deflate and pays a deflate call plus a
    // block header; the large one still has to shrink.
    expect(frames[1]!.compressed).toBe(true)
    expect(frames[1]!.payloadBytes).toBeLessThan(Buffer.byteLength(large))
  })

  it('preserves the binary flag on a compressed and an uncompressed frame', async () => {
    for (const client of wss?.clients ?? []) client.terminate()
    await new Promise<void>((resolve) => { wss?.close(() => { resolve() }) })
    wss = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: { threshold: 0 } })
    await new Promise<void>((resolve) => { wss!.once('listening', resolve) })
    echoPort = (wss.address() as AddressInfo).port
    const small = Buffer.from('binary-small')
    const large = Buffer.alloc(4_096, 7)
    wss.on('connection', (socket) => {
      socket.send(small)
      socket.send(large)
    })
    await proxy?.close()
    proxy = await createRemoteProxy({
      targetPort: echoPort,
      policy: { authorize: () => ({ admitted: true }), handlePairing: () => false },
    })

    const frames = await readFrames(proxy.port, 2)
    // `compress` rides in RSV1; the opcode must stay binary either way.
    expect(frames[0]).toMatchObject({ compressed: false, binary: true })
    expect(frames[1]).toMatchObject({ compressed: true, binary: true })
  })

  it('negotiates deflate on the visitor leg and reduces a large repetitive downlink frame', async () => {
    for (const client of wss?.clients ?? []) client.terminate()
    await new Promise<void>((resolve) => { wss?.close(() => { resolve() }) })
    wss = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: { threshold: 0 } })
    await new Promise<void>((resolve) => { wss!.once('listening', resolve) })
    echoPort = (wss.address() as AddressInfo).port
    const payload = JSON.stringify({ type: 'snapshot', text: 'remote-access-'.repeat(8_192) })
    wss.on('connection', (socket) => { socket.send(payload) })
    await proxy?.close()
    proxy = await createRemoteProxy({
      targetPort: echoPort,
      policy: { authorize: () => ({ admitted: true }), handlePairing: () => false },
    })

    const frame = await readFirstFrame(proxy.port)
    expect(frame.handshake).toContain('101')
    expect(frame.handshake.toLowerCase()).toContain('sec-websocket-extensions: permessage-deflate')
    expect(frame.compressed).toBe(true)
    expect(frame.payloadBytes).toBeLessThan(Buffer.byteLength(payload))

    const received = new Promise<string>((resolve) => {
      const client = new WebSocket('ws://127.0.0.1:' + String(proxy!.port), { perMessageDeflate: { threshold: 0 } })
      client.on('message', (data) => {
        resolve(textOf(data))
        client.close()
      })
    })
    await expect(received).resolves.toBe(payload)
  })

  it('accepts an uncompressed downlink when relay compression is disabled', async () => {
    for (const client of wss?.clients ?? []) client.terminate()
    await new Promise<void>((resolve) => { wss?.close(() => { resolve() }) })
    wss = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: { threshold: 0 } })
    await new Promise<void>((resolve) => { wss!.once('listening', resolve) })
    echoPort = (wss.address() as AddressInfo).port
    const payload = JSON.stringify({ type: 'snapshot', text: 'remote-access-'.repeat(8_192) })
    wss.on('connection', (socket) => { socket.send(payload) })
    await proxy?.close()
    proxy = await createRemoteProxy({
      targetPort: echoPort,
      policy: { authorize: () => ({ admitted: true }), handlePairing: () => false },
      websocketCompression: 'none',
    })

    const frame = await readFirstFrame(proxy.port)
    expect(frame.handshake).toContain('101')
    expect(frame.handshake.toLowerCase()).not.toContain('sec-websocket-extensions')
    expect(frame.compressed).toBe(false)
    expect(frame.payloadBytes).toBe(Buffer.byteLength(payload))
  })

  it('declines the extension on the Host-facing dial while still compressing the visitor leg', async () => {
    for (const client of wss?.clients ?? []) client.terminate()
    await new Promise<void>((resolve) => { wss?.close(() => { resolve() }) })
    // The target accepts compression so a relay that still offered the extension
    // would negotiate it, which makes the offer itself observable.
    wss = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: { threshold: 0 } })
    await new Promise<void>((resolve) => { wss!.once('listening', resolve) })
    echoPort = (wss.address() as AddressInfo).port
    const payload = JSON.stringify({ type: 'snapshot', text: 'remote-access-'.repeat(8_192) })
    wss.on('connection', (socket) => { socket.send(payload) })
    await proxy?.close()
    proxy = await createRemoteProxy({
      targetPort: echoPort,
      policy: { authorize: () => ({ admitted: true }), handlePairing: () => false },
    })

    const frame = await readFirstFrame(proxy.port)
    // Downstream still negotiates: the remote client is the one whose bandwidth matters.
    expect(frame.handshake.toLowerCase()).toContain('sec-websocket-extensions: permessage-deflate')
    expect(frame.compressed).toBe(true)
    expect(frame.payloadBytes).toBeLessThan(Buffer.byteLength(payload))
    // Upstream does not: an offer here would make the target negotiate, and the
    // relay's dial is the only place that offer can come from.
    expect(upgradeRequestHeaders?.['sec-websocket-extensions']).toBeUndefined()
  })

  it('re-offers the extension on the Host-facing dial when the diagnostic hook enables it', async () => {
    for (const client of wss?.clients ?? []) client.terminate()
    await new Promise<void>((resolve) => { wss?.close(() => { resolve() }) })
    wss = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: { threshold: 0 } })
    await new Promise<void>((resolve) => { wss!.once('listening', resolve) })
    echoPort = (wss.address() as AddressInfo).port
    const payload = JSON.stringify({ type: 'snapshot', text: 'remote-access-'.repeat(8_192) })
    wss.on('connection', (socket, request) => {
      upgradeRequestHeaders = request.headers
      socket.send(payload)
    })
    await proxy?.close()
    // The transport diagnostic measures the replaced dual-hop topology by
    // restoring this hop; without it both arms would be the shipped relay, which
    // is why the first version of that diagnostic could not reproduce its result.
    proxyInternals.hostHopDeflate = true
    proxy = await createRemoteProxy({
      targetPort: echoPort,
      policy: { authorize: () => ({ admitted: true }), handlePairing: () => false },
    })

    const frame = await readFirstFrame(proxy.port)
    expect(frame.payloadBytes).toBeLessThan(Buffer.byteLength(payload))
    // The offer is the only thing this hook changes, and it is what a compressing
    // target negotiates on, so its presence on the dial proves the hook took effect.
    expect(upgradeRequestHeaders?.['sec-websocket-extensions']).toContain('permessage-deflate')
  })

  it('forwards the visitor cookie on the upstream dial so the fence authenticates the upgrade', async () => {
    await proxy?.close()
    proxy = await createRemoteProxy({
      targetPort: echoPort,
      policy: { authorize: () => ({ admitted: true }), handlePairing: () => false },
    })
    const echoed = new Promise<string>((resolve) => {
      const client = new WebSocket('ws://127.0.0.1:' + String(proxy!.port) + '/api/remote.mux', { headers: { cookie: 'dsh_remote=v2.device' } })
      // Delay the frame until the upstream handshake completes, so the upgrade request headers are recorded.
      client.on('open', () => { void sleepMs(150).then(() => { client.send('ping') }) })
      client.on('message', () => {
        const cookie = upgradeRequestHeaders?.cookie
        resolve(typeof cookie === 'string' ? cookie : '')
        client.close()
      })
    })
    await expect(echoed).resolves.toBe('dsh_remote=v2.device')
  })

  it('stamps the proxied marker on the upstream dial like the HTTP path', async () => {
    await proxy?.close()
    proxy = await createRemoteProxy({
      targetPort: echoPort,
      policy: { authorize: () => ({ admitted: true }), handlePairing: () => false },
    })
    const marker = new Promise<string>((resolve) => {
      const client = new WebSocket('ws://127.0.0.1:' + String(proxy!.port) + '/api/remote.mux')
      client.on('open', () => { void sleepMs(150).then(() => { client.send('ping') }) })
      client.on('message', () => {
        const value = upgradeRequestHeaders?.['x-dsh-proxied']
        resolve(typeof value === 'string' ? value : '')
        client.close()
      })
    })
    // Stream Remote classification must not disagree with the unary HTTP leg.
    await expect(marker).resolves.toBe('1')
  })

  it('cuts an established relayed WebSocket when the device is revoked', async () => {
    proxyInternals.reauthorizeIntervalMs = 25
    const secret = randomBytes(32)
    const devices = new DeviceRegistry(undefined)
    const realPolicy = createAccessPolicy(secret, devices, { now: () => Date.now() })
    await proxy?.close()
    proxy = await createRemoteProxy({ targetPort: echoPort, policy: realPolicy })
    const token = devices.issueToken(Date.now())
    const pair = await rawRequest(proxy.port, '/pair/' + token, { host: 'fake.tunnel.example' })
    const cookieHeader = pair.headers['set-cookie']
    const cookie = (Array.isArray(cookieHeader) ? (cookieHeader[0] ?? '') : cookieHeader ?? '').split(';')[0]!
    const deviceId = cookie.split('=')[1]!.split('.')[1]!
    const client = new WebSocket('ws://127.0.0.1:' + String(proxy.port) + '/api/events', { headers: { cookie } })
    await new Promise<void>((resolve) => { client.on('open', () => { resolve() }) })
    // The relay is live (upstream echo accepts) — but revocation must not let
    // the already-open socket outlive the device. The re-authorization tick
    // closes the pair within one interval.
    const closed = new Promise<void>((resolve) => { client.on('close', () => { resolve() }) })
    devices.revoke(deviceId)
    await expect(closed).resolves.toBeUndefined()
    expect(devices.isLive(deviceId)).toBe(false)
  })

  it('keeps a relay that still authorizes across a re-authorization tick', async () => {
    proxyInternals.reauthorizeIntervalMs = 20
    await proxy?.close()
    proxy = await createRemoteProxy({
      targetPort: echoPort,
      policy: { authorize: () => ({ admitted: true }), handlePairing: () => false },
    })
    const client = new WebSocket('ws://127.0.0.1:' + String(proxy.port) + '/api/events')
    await new Promise<void>((resolve) => { client.on('open', () => { resolve() }) })
    // Several ticks pass with the gate still admitting: the relay must survive
    // them and keep echoing.
    await sleepMs(80)
    expect(client.readyState).toBe(WebSocket.OPEN)
    const echoed = new Promise<string>((resolve) => {
      client.on('message', (data) => {
        const parts = Array.isArray(data) ? data : [Buffer.isBuffer(data) ? data : Buffer.from(data)]
        resolve(Buffer.concat(parts).toString('utf8'))
      })
    })
    client.send('still here')
    await expect(echoed).resolves.toBe('still here')
    client.close()
  })

  it('buffers frames that precede the upstream handshake and flushes them on open', async () => {
    const upstream = await delayedUpgradeServer()
    await proxy?.close()
    proxy = await createRemoteProxy({
      targetPort: upstream.port,
      policy: { authorize: req => req.headers['x-authorized'] === 'yes' ? { admitted: true } : { admitted: false }, handlePairing: () => false },
    })
    const client = new WebSocket('ws://127.0.0.1:' + String(proxy.port), { headers: { 'x-authorized': 'yes' } })
    await new Promise<void>((resolve) => { client.on('open', () => { resolve() }) })
    client.send('buffered-1')
    client.send('buffered-2')
    // The delayed 101 keeps the upstream CONNECTING, so both frames queue; the flush delivers them.
    const frames = await upstream.received
    expect(frames.length).toBeGreaterThan(0)
    client.close()
    await upstream.close()
  })

  it('closes the pair when the upstream cannot connect', async () => {
    const portProbe = createServer()
    await new Promise<void>((resolve) => { portProbe.listen(0, '127.0.0.1', resolve) })
    const deadPort = (portProbe.address() as AddressInfo).port
    await new Promise<void>((resolve) => { portProbe.close(() => { resolve() }) })
    await proxy?.close()
    proxy = await createRemoteProxy({
      targetPort: deadPort,
      policy: { authorize: req => req.headers['x-authorized'] === 'yes' ? { admitted: true } : { admitted: false }, handlePairing: () => false },
    })
    const client = new WebSocket('ws://127.0.0.1:' + String(proxy.port), { headers: { 'x-authorized': 'yes' } })
    const closed = new Promise<void>((resolve) => { client.on('close', () => { resolve() }) })
    await new Promise<void>((resolve) => { client.on('open', () => { resolve() }) })
    await closed
  })

  it('closes the upstream when the client terminates abnormally', async () => {
    await proxy?.close()
    proxy = await createRemoteProxy({
      targetPort: echoPort,
      policy: { authorize: req => req.headers['x-authorized'] === 'yes' ? { admitted: true } : { admitted: false }, handlePairing: () => false },
    })
    const echoClosed = new Promise<void>((resolve) => {
      wss!.once('connection', (socket) => { socket.on('close', () => { resolve() }) })
    })
    const client = new WebSocket('ws://127.0.0.1:' + String(proxy.port), { headers: { 'x-authorized': 'yes' } })
    await new Promise<void>((resolve) => { client.on('open', () => { resolve() }) })
    client.terminate()
    await echoClosed
  })

  it('relays upstream pings to the visitor so a ponging leg survives', async () => {
    await proxy?.close()
    proxy = await createRemoteProxy({
      targetPort: echoPort,
      policy: { authorize: () => ({ admitted: true }), handlePairing: () => false },
    })
    // The upstream pings on a fast cadence, standing in for the gateway's
    // heartbeat interval; a forwarded ping is the visitor leg's only traffic.
    wss!.on('connection', (socket) => {
      const pings = setInterval(() => { socket.ping() }, 5)
      socket.on('close', () => { clearInterval(pings) })
    })
    const relayed = new Promise<void>((resolve) => {
      let seen = 0
      const client = new WebSocket('ws://127.0.0.1:' + String(proxy!.port) + '/api/remote.mux')
      // The ws library answers pings at the protocol level, like a browser;
      // the client-side 'ping' event only fires if the relay forwarded them.
      client.on('ping', () => {
        seen += 1
        if (seen >= 3) {
          client.close()
          resolve()
        }
      })
    })
    await expect(relayed).resolves.toBeUndefined()
  })

  it('drops an upstream ping once the downstream leg began closing', async () => {
    // A zero miss budget closes the pair on the first relayed ping; the leg is
    // the silent raw socket, so it stays in CLOSING and later pings arrive with
    // no open leg to forward to.
    proxyInternals.pongMissMax = 0
    await proxy?.close()
    proxy = await createRemoteProxy({
      targetPort: echoPort,
      policy: { authorize: () => ({ admitted: true }), handlePairing: () => false },
    })
    let pings = 0
    wss!.on('connection', (socket) => {
      // Stop reading so the relay's close frame is never processed: the target
      // keeps its end open and keeps pinging while the downstream leg closes.
      socket.pause()
      const timer = setInterval(() => { pings += 1; socket.ping() }, 5)
      socket.on('close', () => { clearInterval(timer) })
    })
    const leg = await silentLeg(proxy.port, '/api/remote.mux')
    await expect.poll(() => pings, { timeout: 2_000 }).toBeGreaterThan(3)
    leg.destroy()
  })

  it('closes the pair when the downstream leg stops answering relayed pings', async () => {
    proxyInternals.pongMissMax = 1
    await proxy?.close()
    proxy = await createRemoteProxy({
      targetPort: echoPort,
      policy: { authorize: () => ({ admitted: true }), handlePairing: () => false },
    })
    // The second unanswered relayed ping exceeds the miss budget: the pair
    // must close, ending the upstream fan-out into the dead leg.
    const upstreamClosed = new Promise<void>((resolve) => {
      wss!.on('connection', (socket) => {
        const pings = setInterval(() => { socket.ping() }, 5)
        socket.on('close', () => { clearInterval(pings); resolve() })
      })
    })
    const leg = await silentLeg(proxy.port, '/api/remote.mux')
    const closeFrame = new Promise<Buffer>((resolve) => {
      leg.on('data', (chunk: Buffer) => {
        if ((chunk[0]! & 0x0f) === 0x8) resolve(chunk)
      })
    })
    await expect(upstreamClosed).resolves.toBeUndefined()
    await expect(closeFrame).resolves.toBeDefined()
    leg.destroy()
  })

  it('buffers pre-open frames and refuses a flooding client', async () => {
    // A blackhole upstream accepts TCP but never completes the WebSocket handshake,
    // keeping the relay's upstream CONNECTING so the pending path is deterministic.
    const sockets = new Set<ReturnType<typeof connect>>()
    const blackhole: NetServer = createNetServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => { sockets.delete(socket) })
    })
    await new Promise<void>((resolve) => { blackhole.listen(0, '127.0.0.1', resolve) })
    const blackholePort = (blackhole.address() as AddressInfo).port
    proxyInternals.pendingMaxBytes = 32
    await proxy?.close()
    proxy = await createRemoteProxy({
      targetPort: blackholePort,
      policy: {
        authorize: req => req.headers['x-authorized'] === 'yes' ? { admitted: true } : { admitted: false },
        handlePairing: () => false,
      },
    })
    const client = new WebSocket('ws://127.0.0.1:' + String(proxy.port), { headers: { 'x-authorized': 'yes' } })
    const closed = new Promise<void>((resolve) => { client.on('close', () => { resolve() }) })
    await new Promise<void>((resolve) => { client.on('open', () => { resolve() }) })
    for (let index = 0; index < 65; index++) {
      if (client.readyState === WebSocket.OPEN) client.send('frame-' + String(index))
    }
    await closed
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => { blackhole.close(() => { resolve() }) })
  })

  it('refuses a frame over the payload bound', async () => {
    proxyInternals.maxPayload = 1024
    await proxy?.close()
    proxy = await createRemoteProxy({
      targetPort: echoPort,
      policy: { authorize: req => req.headers['x-authorized'] === 'yes' ? { admitted: true } : { admitted: false }, handlePairing: () => false },
    })
    const client = new WebSocket('ws://127.0.0.1:' + String(proxy.port), { headers: { 'x-authorized': 'yes' } })
    const closed = new Promise<number>((resolve) => { client.on('close', (code) => { resolve(code) }) })
    await new Promise<void>((resolve) => { client.on('open', () => { resolve() }) })
    client.send(Buffer.alloc(2 * 1024))
    await expect(closed).resolves.toBe(1009)
  })

  it('closes the pair when the upstream send queue exceeds the backlog bound', async () => {
    // The upstream completes the handshake but never reads again, so the
    // relay's send queue to it stays congested: the second downstream frame
    // trips the backlog bound deterministically. Compression is disabled so the
    // bound measures these fixture bytes rather than their much smaller deflate form.
    const upstream = await silentUpgradeServer()
    proxyInternals.backlogMaxBytes = 1024
    await proxy?.close()
    proxy = await createRemoteProxy({
      targetPort: upstream.port,
      policy: { authorize: () => ({ admitted: true }), handlePairing: () => false },
      websocketCompression: 'none',
    })
    const client = new WebSocket('ws://127.0.0.1:' + String(proxy.port))
    const closed = new Promise<void>((resolve) => { client.on('close', () => { resolve() }) })
    await new Promise<void>((resolve) => { client.on('open', () => { resolve() }) })
    client.send(Buffer.alloc(8 * 1024 * 1024))
    client.send('after')
    await closed
    await upstream.close()
  })
})

describe('teardown', () => {
  it('close stops the listener and survives a second call', async () => {
    const proxy = await startProxy()
    const port = proxy.port
    await proxy.close()
    await proxy.close()
    await expect(rawRequest(port, '/', { host: 'fake.tunnel.example' })).rejects.toThrow()
  })
})

describe('createAccessPolicy integration', () => {
  it('pairs a one-time token through the real proxy; revoking the device then kills the cookie', async () => {
    const secret = randomBytes(32)
    const devices = new DeviceRegistry(undefined)
    const realPolicy = createAccessPolicy(secret, devices, { now: () => Date.now() })
    await proxy?.close()
    proxy = await createRemoteProxy({ targetPort, policy: realPolicy })
    const token = devices.issueToken(Date.now())
    const pair = await rawRequest(proxy.port, '/pair/' + token, { host: 'fake.tunnel.example' })
    expect(pair.status).toBe(302)
    const cookieHeader = pair.headers['set-cookie']
    const cookie = (Array.isArray(cookieHeader) ? (cookieHeader[0] ?? '') : cookieHeader ?? '').split(';')[0]!
    const unpaired = await rawRequest(proxy.port, '/', { host: 'fake.tunnel.example' })
    expect(unpaired.status).toBe(401)
    const paired = await rawRequest(proxy.port, '/', { host: 'fake.tunnel.example', cookie })
    expect(paired.status).toBe(201)
    // The consumed token cannot pair again; revoking the device ends the cookie.
    const reused = await rawRequest(proxy.port, '/pair/' + token, { host: 'fake.tunnel.example' })
    expect(reused.status).toBe(401)
    const deviceId = cookie.split('=')[1]!.split('.')[1]!
    devices.revoke(deviceId)
    const denied = await rawRequest(proxy.port, '/', { host: 'fake.tunnel.example', cookie })
    expect(denied.status).toBe(401)
  })
})

/** Read one server-to-client frame after offering permessage-deflate. */
async function readFirstFrame(port: number): Promise<{ handshake: string; compressed: boolean; payloadBytes: number }> {
  const frames = await readFrames(port, 1)
  const first = frames[0]!
  return { handshake: first.handshake, compressed: first.compressed, payloadBytes: first.payloadBytes }
}

/**
 * Read `count` server-to-client frames from one upgraded socket.
 *
 * The frames stay raw on purpose: RSV1 is the only direct evidence that the
 * relay compressed a frame, and the negotiated extension hides that decision
 * from any WebSocket client that would inflate it.
 * @param port - relay port to connect to.
 * @param count - number of complete frames to read before closing.
 * @returns each frame's handshake, RSV1 flag, opcode-derived binary flag, and payload length.
 */
async function readFrames(
  port: number,
  count: number,
): Promise<{ handshake: string; compressed: boolean; binary: boolean; payloadBytes: number }[]> {
  const socket = connect(port, '127.0.0.1')
  await once(socket, 'connect')
  const iterator = socket[Symbol.asyncIterator]()
  let buffered = Buffer.alloc(0)
  const readBytes = async (wanted: number): Promise<Buffer> => {
    while (buffered.length < wanted) {
      const next = await iterator.next()
      if (next.done === true) throw new Error('WebSocket closed before a complete frame arrived')
      buffered = Buffer.concat([buffered, next.value])
    }
    const taken = buffered.subarray(0, wanted)
    buffered = buffered.subarray(wanted)
    return taken
  }
  try {
    socket.write([
      'GET /api/remote.mux HTTP/1.1',
      'Host: 127.0.0.1',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
      'Sec-WebSocket-Version: 13',
      'Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits=15',
      '\r\n',
    ].join('\r\n'))
    let headerEnd = buffered.indexOf('\r\n\r\n')
    while (headerEnd < 0) {
      const next = await iterator.next()
      if (next.done === true) throw new Error('WebSocket closed during the upgrade')
      buffered = Buffer.concat([buffered, next.value])
      headerEnd = buffered.indexOf('\r\n\r\n')
    }
    const handshake = buffered.subarray(0, headerEnd).toString('utf8')
    buffered = buffered.subarray(headerEnd + 4)
    const frames: { handshake: string; compressed: boolean; binary: boolean; payloadBytes: number }[] = []
    for (let index = 0; index < count; index++) {
      const first = await readBytes(2)
      const compressed = (first[0]! & 0x40) !== 0
      const binary = (first[0]! & 0x0f) === 0x02
      const masked = (first[1]! & 0x80) !== 0
      let payloadBytes = first[1]! & 0x7f
      if (payloadBytes === 126) payloadBytes = (await readBytes(2)).readUInt16BE(0)
      else if (payloadBytes === 127) {
        const wide = (await readBytes(8)).readBigUInt64BE(0)
        if (wide > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('frame is too large to measure')
        payloadBytes = Number(wide)
      }
      await readBytes(payloadBytes + (masked ? 4 : 0))
      frames.push({ handshake, compressed, binary, payloadBytes })
    }
    return frames
  } finally {
    socket.destroy()
  }
}

/**
 * A raw upstream that completes the WebSocket handshake and never reads again,
 * so a relayed send queue to it congests deterministically.
 * @returns its port and teardown.
 */
async function silentUpgradeServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<Socket>()
  const server = createNetServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => { sockets.delete(socket) })
    socket.once('data', (chunk: Buffer) => {
      const key = /Sec-WebSocket-Key: (.+)\r\n/i.exec(chunk.toString('utf8'))?.[1]
      if (key === undefined) return
      const accept = createHash('sha1').update(key.trim() + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  return {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    },
  }
}

/**
 * A raw upstream that accepts TCP, delays the WebSocket 101 by 200ms, and
 * reports the first frames it receives after the handshake — the deterministic
 * stand-in for an upstream whose handshake completes slowly.
 * @returns its port, a promise of post-handshake frame bytes, and teardown.
 */
async function delayedUpgradeServer(): Promise<{ port: number; received: Promise<Buffer[]>; close: () => Promise<void> }> {
  const sockets = new Set<Socket>()
  const frames: Buffer[] = []
  let notify!: (frames: Buffer[]) => void
  const received = new Promise<Buffer[]>((resolve) => { notify = resolve })
  const server = createNetServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => { sockets.delete(socket) })
    let request: Buffer | undefined
    socket.on('data', (chunk: Buffer) => {
      if (request === undefined) {
        request = chunk
        const key = /Sec-WebSocket-Key: (.+)\r\n/i.exec(chunk.toString('utf8'))?.[1]
        if (key === undefined) return
        const accept = createHash('sha1').update(key.trim() + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
        setTimeout(() => {
          socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
        }, 200)
        return
      }
      frames.push(chunk)
      notify(frames)
    })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  return {
    port: (server.address() as AddressInfo).port,
    received,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    },
  }
}
