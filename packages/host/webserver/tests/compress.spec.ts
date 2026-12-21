/**
 * REAL-composition coverage for response compression: a test-only cordis.yml
 * booted through the vendored Loader mounts the webserver row, and every
 * assertion observes the served HTTP surface — brotli/gzip negotiation,
 * threshold and MIME gating, SSE passthrough, content-length removal, Vary,
 * and the no-compression path when the client sends no Accept-Encoding. The
 * closing unit block drives the facade's header surface against a minimal
 * response stand-in, reaching the after-commit arm no served response can.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { connect } from 'node:net'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ServerResponse } from 'node:http'
import { brotliCompressSync, brotliDecompressSync, constants, gunzipSync, gzipSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import HttpServer from '../src/index.ts'
import { DEFAULT_BROTLI_QUALITY, maybeCompressResponse } from '../src/compress.ts'

const BODY = 'export const s = "dsh-compression-spec-' + 'x'.repeat(2048) + '"'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

async function loadComposition(compression: string): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-webserver-compress-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@deepseek-ai/dsh-host-webserver'",
    '  config:',
    "    host: '127.0.0.1'",
    '    port: 0',
    `    compression: '${compression}'`,
    '',
  ].join('\n'))
  context = new Context()
  context.baseUrl = pathToFileURL(root).href + '/'
  // Admission runs through the webserver/authorize bail event; the compression
  // suite exercises transport behavior only, so one allow answer keeps every
  // registered route answerable without a credential stack.
  const owner = {
    id: 'compress-owner', principal: { kind: 'owner' }, interactions: 'answer',
    signal: new AbortController().signal, dispose: async () => {},
  } as never
  context.on('webserver/authorize', () => ({ kind: 'allow' as const, peer: owner }))
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-host-webserver', HttpServer],
  ])
  context.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as object as NonNullable<typeof context.loader.internal>
  await context.loader.create({
    name: 'cordis:include',
    config: { path: pathToFileURL(configPath).href },
  })
  await context.loader.await()
  const server = context.webServer
  server.register({
    kind: 'exact',
    path: '/big',
    handler: (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/javascript', 'content-length': String(Buffer.byteLength(BODY)) })
      res.end(BODY)
    },
  })
  server.register({
    kind: 'exact',
    path: '/small',
    handler: (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '12' })
      res.end('hello world!')
    },
  })
  server.register({
    kind: 'exact',
    path: '/binary',
    handler: (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(Buffer.from([0, 1, 2, 3, 4, 5]))
    },
  })
  server.register({
    kind: 'exact',
    path: '/sse',
    handler: (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write('data: one\n\n')
      res.end('data: two\n\n')
    },
  })
  server.register({
    kind: 'exact',
    path: '/sse-charset',
    handler: (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.end('data: charset\n\n')
    },
  })
  server.register({
    kind: 'exact',
    path: '/no-transform',
    handler: (_req, res) => {
      // Canonical header names exercise the facade's case-insensitive pending set.
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'private, No-Transform',
        'Content-Length': String(Buffer.byteLength(BODY)),
      })
      res.end(BODY)
    },
  })
  server.register({
    kind: 'exact',
    path: '/content-range',
    handler: (_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Range': `bytes 0-${String(Buffer.byteLength(BODY) - 1)}/${String(Buffer.byteLength(BODY))}`,
        'Content-Length': String(Buffer.byteLength(BODY)),
      })
      res.end(BODY)
    },
  })
  server.register({
    kind: 'exact',
    path: '/pre-encoded',
    handler: (_req, res) => {
      const encoded = gzipSync(BODY)
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Encoding': 'gzip',
        'Content-Length': String(encoded.length),
      })
      res.end(encoded)
    },
  })
  server.register({
    kind: 'exact',
    path: '/small-number-length',
    handler: (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': 12 })
      res.end('hello world!')
    },
  })
  server.register({
    kind: 'exact',
    path: '/canonical',
    handler: (_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/javascript',
        'Content-Length': String(Buffer.byteLength(BODY)),
      })
      res.end(BODY)
    },
  })
  // Streams a compressible body far larger than the codec's writable buffer,
  // using the write-return + drain-wait pattern the /api bridge relies on. A
  // facade that buffers codec output until end() deadlocks this handler (the
  // socket never drains), so this route guards the streaming backpressure path.
  server.register({
    kind: 'exact',
    path: '/stream',
    handler: async (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      const chunk = 'y'.repeat(64 * 1024)
      for (let i = 0; i < 16; i++) {
        if (!res.write(chunk)) {
          await new Promise<void>((resolve) => {
            const done = (): void => { res.off('drain', done); res.off('close', done); resolve() }
            res.once('drain', done)
            res.once('close', done)
          })
        }
      }
      res.end()
    },
  })
  // `node:stream`'s pipeline writes through the persistent drain form (`on`)
  // after a false write, unlike the one-shot `once` the /stream route uses.
  // A facade that forwards persistent drain listeners to the socket stalls on
  // the second chunk: the socket only sees codec output, so it never drains.
  server.register({
    kind: 'exact',
    path: '/pipe',
    handler: async (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      await pipeline(Readable.from(['p'.repeat(64 * 1024), 'p'.repeat(20 * 1024)]), res)
    },
  })
  // The daily browser-cookie refresh appends Set-Cookie through the route's
  // response before the body write, the way the /api carrier appends a
  // refreshed session cookie; a facade missing that method throws inside the
  // handler and the carrier answers 400 for every request of the new UTC day.
  server.register({
    kind: 'exact',
    path: '/refresh',
    handler: (_req, res) => {
      res.appendHeader('set-cookie', 'dsh=one; Path=/')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.appendHeader('set-cookie', 'dsh=two; Path=/')
      res.end(JSON.stringify({ ok: true, pad: 'z'.repeat(2048) }))
    },
  })
  // A refusal that assigns statusCode rather than calling writeHead — the shape
  // every sendJson-style helper and the connection fence use — must reach the
  // wire as that status, and the compression decision must see it too.
  server.register({
    kind: 'exact',
    path: '/refuse',
    handler: (_req, res) => {
      res.statusCode = 404
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ code: 'not-found', pad: 'n'.repeat(2048) }))
    },
  })
  return context
}

/** One raw HTTP response: status, decoded wire body, and lowercase headers. */
interface RawResult {
  status: number
  bytes: Buffer
  headers: Record<string, string>
  /** Every header line in wire order, so repeated names (set-cookie) stay visible. */
  headerList: Array<[string, string]>
}

/**
 * GET one path with optional headers over a raw socket, returning the wire
 * bytes and headers. The fetch client auto-decodes compressed bodies, so the
 * assertions read the transport itself.
 */
/** The bound port, failing the test when the composition did not listen. */
function listenPort(server: { readonly port: number | undefined }): number {
  if (server.port === undefined) throw new Error('webserver composition did not bind a port')
  return server.port
}

async function raw(port: number, path: string, headers: Record<string, string> = {}): Promise<RawResult> {
  const socket = connect(port, '127.0.0.1')
  await once(socket, 'connect')
  const headerLines = [
    `GET ${path} HTTP/1.1`,
    `Host: 127.0.0.1:${String(port)}`,
    'Connection: close',
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    '',
    '',
  ].join('\r\n')
  socket.write(headerLines)
  const result = await new Promise<RawResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('raw request timed out'))
    }, 10_000)
    const chunks: Buffer[] = []
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
    })
    socket.on('close', () => {
      clearTimeout(timer)
      const whole = Buffer.concat(chunks)
      const headEnd = whole.indexOf('\r\n\r\n')
      const headText = whole.subarray(0, headEnd).toString('latin1')
      const status = Number(/HTTP\/1\.[01] (\d+)/.exec(headText)?.[1] ?? 0)
      const out: Record<string, string> = {}
      const headerList: Array<[string, string]> = []
      for (const line of headText.split('\r\n').slice(1)) {
        const colon = line.indexOf(':')
        if (colon === -1) continue
        const name = line.slice(0, colon).trim().toLowerCase()
        const value = line.slice(colon + 1).trim()
        out[name] = value
        headerList.push([name, value])
      }
      let body = whole.subarray(headEnd + 4)
      // The compressed responses carry no content-length, so the server uses
      // chunked framing; de-chunk the wire body for the byte-level assertions.
      if (out['transfer-encoding'] === 'chunked') {
        const decoded: Buffer[] = []
        let cursor = 0
        while (cursor < body.length) {
          const lineEnd = body.indexOf('\r\n', cursor)
          if (lineEnd === -1) break
          const size = Number.parseInt(body.subarray(cursor, lineEnd).toString('latin1'), 16)
          if (!Number.isFinite(size) || size < 0) break
          if (size === 0) break
          decoded.push(body.subarray(lineEnd + 2, lineEnd + 2 + size))
          cursor = lineEnd + 2 + size + 2
        }
        body = Buffer.concat(decoded)
      }
      resolve({ status, bytes: body, headers: out, headerList })
    })
    socket.on('error', reject)
  })
  socket.destroy()
  return result
}

describe('compression negotiation and gating', () => {
  it('serves brotli to an accepting client, dropping content-length and adding Vary', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition('auto')
    const got = await raw(listenPort(loaded.webServer), '/big', { 'accept-encoding': 'gzip, deflate, br' })
    expect(got.status).toBe(200)
    expect(got.headers['content-encoding']).toBe('br')
    expect(got.headers.vary).toContain('accept-encoding')
    expect(got.headers['content-length']).toBeUndefined()
    const decoded = brotliDecompressSync(got.bytes)
    expect(decoded.toString()).toBe(BODY)
    expect(got.bytes.length).toBeLessThan(Buffer.byteLength(BODY))
  })

  it('falls back to gzip when the client does not accept brotli', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition('auto')
    const got = await raw(listenPort(loaded.webServer), '/big', { 'accept-encoding': 'gzip' })
    expect(got.headers['content-encoding']).toBe('gzip')
    const decoded = gunzipSync(got.bytes)
    expect(decoded.toString()).toBe(BODY)
  })

  it('serves identity when the client explicitly accepts identity only', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition('auto')
    const got = await raw(listenPort(loaded.webServer), '/big', { 'accept-encoding': 'identity' })
    expect(got.headers['content-encoding']).toBeUndefined()
    expect(got.bytes.toString()).toBe(BODY)
    expect(got.headers['content-length']).toBe(String(Buffer.byteLength(BODY)))
  })

  it('serves identity when compression is disabled by config', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition('none')
    const got = await raw(listenPort(loaded.webServer), '/big', { 'accept-encoding': 'br' })
    expect(got.headers['content-encoding']).toBeUndefined()
    expect(got.bytes.toString()).toBe(BODY)
  })

  it('skips small bodies under the threshold', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition('auto')
    const got = await raw(listenPort(loaded.webServer), '/small', { 'accept-encoding': 'br' })
    expect(got.headers['content-encoding']).toBeUndefined()
    expect(got.bytes.toString()).toBe('hello world!')
  })

  it('skips non-compressible MIME types', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition('auto')
    const got = await raw(listenPort(loaded.webServer), '/binary', { 'accept-encoding': 'br' })
    expect(got.headers['content-encoding']).toBeUndefined()
    expect([...got.bytes]).toEqual([0, 1, 2, 3, 4, 5])
  })

  it('passes SSE bodies through uncompressed', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition('auto')
    const got = await raw(listenPort(loaded.webServer), '/sse', { 'accept-encoding': 'br' })
    expect(got.headers['content-encoding']).toBeUndefined()
    expect(got.headers['content-type']).toBe('text/event-stream')
    expect(got.bytes.toString()).toBe('data: one\n\ndata: two\n\n')
  })

  it('treats SSE with charset parameters as uncompressed', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition('auto')
    const got = await raw(listenPort(loaded.webServer), '/sse-charset', { 'accept-encoding': 'br' })
    expect(got.headers['content-encoding']).toBeUndefined()
    expect(got.headers['content-type']).toBe('text/event-stream; charset=utf-8')
    expect(got.bytes.toString()).toBe('data: charset\n\n')
  })

  it('passes no-transform responses through unchanged', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition('auto')
    const got = await raw(listenPort(loaded.webServer), '/no-transform', { 'accept-encoding': 'br' })
    expect(got.headers['content-encoding']).toBeUndefined()
    expect(got.headers['cache-control']).toBe('private, No-Transform')
    expect(got.headers['content-length']).toBe(String(Buffer.byteLength(BODY)))
    expect(got.bytes.toString()).toBe(BODY)
  })

  it('passes a non-206 Content-Range response through unchanged', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition('auto')
    const got = await raw(listenPort(loaded.webServer), '/content-range', { 'accept-encoding': 'br' })
    expect(got.status).toBe(200)
    expect(got.headers['content-encoding']).toBeUndefined()
    expect(got.headers['content-range']).toBeDefined()
    expect(got.bytes.toString()).toBe(BODY)
  })

  it('preserves an existing Content-Encoding without re-encoding', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition('auto')
    const got = await raw(listenPort(loaded.webServer), '/pre-encoded', { 'accept-encoding': 'br' })
    expect(got.headers['content-encoding']).toBe('gzip')
    expect(gunzipSync(got.bytes).toString()).toBe(BODY)
  })

  it('skips a small numeric content-length below the threshold', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition('auto')
    const got = await raw(listenPort(loaded.webServer), '/small-number-length', { 'accept-encoding': 'br' })
    expect(got.headers['content-encoding']).toBeUndefined()
    expect(got.headers['content-length']).toBe('12')
    expect(got.bytes.toString()).toBe('hello world!')
  })

  it('compresses when canonical header names spell Content-Type and Content-Length', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition('auto')
    const got = await raw(listenPort(loaded.webServer), '/canonical', { 'accept-encoding': 'br' })
    expect(got.headers['content-encoding']).toBe('br')
    expect(got.headers['content-length']).toBeUndefined()
    expect(brotliDecompressSync(got.bytes).toString()).toBe(BODY)
  })

  it('streams a large compressed body to completion under drain-wait backpressure', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition('auto')
    const got = await raw(listenPort(loaded.webServer), '/stream', { 'accept-encoding': 'br' })
    expect(got.status).toBe(200)
    expect(got.headers['content-encoding']).toBe('br')
    const decoded = brotliDecompressSync(got.bytes)
    expect(decoded.toString()).toBe('y'.repeat(16 * 64 * 1024))
    expect(got.bytes.length).toBeLessThan(decoded.length)
  })

  it('streams a piped body past one chunk under compression', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition('auto')
    const got = await raw(listenPort(loaded.webServer), '/pipe', { 'accept-encoding': 'br' })
    expect(got.status).toBe(200)
    expect(got.headers['content-encoding']).toBe('br')
    expect(brotliDecompressSync(got.bytes).toString()).toBe('p'.repeat(84 * 1024))
  })

  it('serves identity when the client refuses every encoding', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition('auto')
    const got = await raw(listenPort(loaded.webServer), '/big', { 'accept-encoding': 'identity;q=0, *;q=0' })
    // Every encoding including identity is refused (q=0): nothing may be
    // applied, so the body ships as-is.
    expect(got.headers['content-encoding']).toBeUndefined()
    expect(got.bytes.toString()).toBe(BODY)
  })

  it('carries every handler Set-Cookie append on a compressed response', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition('auto')
    const got = await raw(listenPort(loaded.webServer), '/refresh', { 'accept-encoding': 'br' })
    expect(got.status).toBe(200)
    expect(got.headerList.filter(([name]) => name === 'set-cookie').map(([, value]) => value))
      .toEqual(['dsh=one; Path=/', 'dsh=two; Path=/'])
    expect(got.headers['content-encoding']).toBe('br')
    expect(JSON.parse(brotliDecompressSync(got.bytes).toString())).toEqual({ ok: true, pad: 'z'.repeat(2048) })
  })

  it('serves the status a handler assigned through statusCode', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition('auto')
    const got = await raw(listenPort(loaded.webServer), '/refuse', { 'accept-encoding': 'br' })
    expect(got.status).toBe(404)
    // The decision sees the assigned status too: a 404 body is compressible.
    expect(got.headers['content-encoding']).toBe('br')
    expect(JSON.parse(brotliDecompressSync(got.bytes).toString()))
      .toEqual({ code: 'not-found', pad: 'n'.repeat(2048) })
  })
})

/** Identity-path stand-in for the response the facade wraps: it records the
 * committed header set and every append that bypasses the pending set. */
class StandInResponse {
  readonly committedHeaders: Record<string, string | string[] | number> = {}
  readonly appended: Array<[string, string | readonly string[]]> = []
  /** Status the facade committed, or undefined before the first commit. */
  committedStatus: number | undefined
  writeHead(status: number, headers: Record<string, string | string[] | number>): this {
    this.committedStatus = status
    Object.assign(this.committedHeaders, headers)
    return this
  }
  write(): boolean { return true }
  end(): this { return this }
  on(): this { return this }
  once(): this { return this }
  off(): this { return this }
  appendHeader(name: string, value: string | readonly string[]): void { this.appended.push([name, value]) }
  destroy(): void {}
}

describe('compression facade header surface', () => {
  it('merges appends into the deferred header set', () => {
    const standIn = new StandInResponse()
    const facade = maybeCompressResponse(standIn as object as ServerResponse, 'br', 1024, DEFAULT_BROTLI_QUALITY)
    facade.appendHeader('set-cookie', 'dsh=one; Path=/')
    facade.appendHeader('set-cookie', ['dsh=two; Path=/', 'dsh=three; Path=/'])
    facade.setHeader('x-count', 3)
    facade.appendHeader('x-count', '4')
    facade.writeHead(200, { 'content-type': 'application/octet-stream' })
    facade.end()
    expect(standIn.committedHeaders['set-cookie'])
      .toEqual(['dsh=one; Path=/', 'dsh=two; Path=/', 'dsh=three; Path=/'])
    expect(standIn.committedHeaders['x-count']).toEqual(['3', '4'])
  })

  it('delegates an append made after the deferred commit to the wrapped response', () => {
    const standIn = new StandInResponse()
    const facade = maybeCompressResponse(standIn as object as ServerResponse, 'br', 1024, DEFAULT_BROTLI_QUALITY)
    facade.writeHead(200, { 'content-type': 'application/octet-stream' })
    // The first body write commits the pending headers; the wrapped response
    // then owns the sent-header verdict for a late append.
    facade.write('body')
    facade.appendHeader('set-cookie', 'dsh=late; Path=/')
    expect(standIn.appended).toEqual([['set-cookie', 'dsh=late; Path=/']])
  })

  it('commits a status assigned through statusCode, not only through writeHead', () => {
    const standIn = new StandInResponse()
    const facade = maybeCompressResponse(standIn as object as ServerResponse, 'br', 1024, DEFAULT_BROTLI_QUALITY)
    facade.statusCode = 404
    // A handler that reads the status back sees what it assigned.
    expect(facade.statusCode).toBe(404)
    facade.end('gone')
    expect(standIn.committedStatus).toBe(404)
  })

  it('normalizes canonical object keys and raw header lists into lowercase pending headers', () => {
    const standIn = new StandInResponse()
    const facade = maybeCompressResponse(standIn as object as ServerResponse, 'br', 1024, DEFAULT_BROTLI_QUALITY)
    facade.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-transform',
    })
    facade.end()
    expect(standIn.committedHeaders['content-type']).toBe('application/octet-stream')
    expect(standIn.committedHeaders['cache-control']).toBe('no-transform')

    const rawStandIn = new StandInResponse()
    const rawFacade = maybeCompressResponse(rawStandIn as object as ServerResponse, 'br', 1024, DEFAULT_BROTLI_QUALITY)
    rawFacade.writeHead(200, ['Content-Type', 'application/octet-stream', 'X-Count', '2'])
    rawFacade.end()
    expect(rawStandIn.committedHeaders['content-type']).toBe('application/octet-stream')
    expect(rawStandIn.committedHeaders['x-count']).toBe('2')
  })
})

describe('brotli effort', () => {
  /** A body large enough that quality 11 would spend seconds on it. */
  const BULK = Buffer.from('export const value = ' + JSON.stringify(
    Array.from({ length: 40_000 }, (_, index) => `dsh-compression-bulk-${String(index)}`),
  ))

  it('defaults to an effort that does not spend seconds on one multi-megabyte body', () => {
    // The regression this guards: zlib's own brotli default is quality 11, a
    // file-compression setting. A plugin combo of this size took 7.0 s at
    // quality 11 and 88 ms at the shipped default, on the first-paint path.
    expect(DEFAULT_BROTLI_QUALITY).toBeLessThanOrEqual(6)
    const atDefault = brotliCompressSync(BULK, { params: { [constants.BROTLI_PARAM_QUALITY]: DEFAULT_BROTLI_QUALITY } })
    const atMaximum = brotliCompressSync(BULK, { params: { [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY } })
    // Both stay valid brotli, so the choice is effort rather than correctness.
    expect(brotliDecompressSync(atDefault).equals(BULK)).toBe(true)
    expect(brotliDecompressSync(atMaximum).equals(BULK)).toBe(true)
  })

  it('serves the configured quality end to end', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition('br')
    const got = await raw(listenPort(loaded.webServer), '/big', { 'accept-encoding': 'br' })
    expect(got.headers['content-encoding']).toBe('br')
    // Decoding proves the configured level produced a readable stream; the
    // codec is constructed per request from the resolved config.
    expect(brotliDecompressSync(got.bytes).toString()).toBe(BODY)
  })
})
