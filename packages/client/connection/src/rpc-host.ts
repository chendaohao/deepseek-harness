/** Host registry and HTTP adapter for generic Connection RPC channels. */

import { brotliDecompressSync, gunzipSync, inflateRawSync, unzipSync } from 'node:zlib'
import { Context, Service, type LoggerService } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import type { PeerScope, Principal } from '@deepseek-ai/dsh-typert-protocol'
import type { ConnectionInteractions } from './connect-protocol.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ClientRequest, RpcId as RpcIdType } from './rpc.ts'
import { clientRequestSchema } from './rpc-schema.ts'
import { bridge } from './http-bridge.ts'
import { isRemoteAuthority, isTrustedApiRequest } from './api-request-trust.ts'
import { API_PATH } from './api-path.ts'
import { Peer } from './peer.ts'
import type { ConnectionAuthentication } from './authentication.ts'
import type {
  PeerAdmission,
  ConnectionFetchRoute,
  ConnectionFetchHandler,
  HostConnectionFetch,
  ConnectionRpcEndpointMatcher,
  ConnectionRpcFailure,
  ConnectionRpcHandler,
  ConnectionRpcResult,
  ConnectionRequestRejection,
  ConnectionTrustRequest,
  HostConnectionHandle,
  HostConnectionRpc,
} from './rpc.ts'

const INVALID_REQUEST_RPC_ID = brandString<RpcIdType>('invalid-request')
const CHANNEL_PATTERN = /^\/[A-Za-z0-9._~-]+$/
const ENDPOINT_SEGMENT_PATTERN = /^[A-Za-z0-9_$.-]+$/

/** Upper bound for one decompressed RPC JSON body. Mobile browsers compress
 * uploads (`content-encoding: gzip`), and a compressed body expands here, so
 * the bound applies to the decoded size — below the bridge's 300 MiB buffered
 * raw cap, since JSON text compresses at roughly an order of magnitude. */
const MAX_DECOMPRESSED_BODY_BYTES = 64 * 1024 * 1024

interface ConnectionRpcInterceptor {
  readonly matches: ConnectionRpcEndpointMatcher
  readonly fetchHandler: ConnectionFetchHandler
}

interface RegisteredFetchRoute {
  readonly methods: ReadonlySet<string>
  readonly requestBody: ConnectionFetchRoute['requestBody']
  readonly fetch: ConnectionFetchRoute['fetch']
}

interface ConnectionServerResponse {
  readonly type: 'server-response'
  readonly rpcId: RpcIdType
  readonly result: ConnectionRpcResult<unknown>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host Connection transport and RPC registrations. */
    connection: HostConnectionHandle
  }
}

/** Host Connection service whose channel registrations belong to the caller fiber. */
export class HostConnectionService extends Service implements HostConnectionHandle {
  /** Connection-owned Peer for trusted in-process callers, not network authentication. */
  readonly browserPeer: PeerScope
  /**
   * Credential verifier sub-service, typed for consumers and resolved by Cordis
   * under `connection.authentication`. It carries no instance field on purpose:
   * a field with this name shadows the association, and Cordis resolves
   * `connection.<prop>` against the CALLING fiber, so a plugin that injects only
   * `connection` would throw inside {@link admit} instead of reaching the store.
   */
  declare readonly authentication: ConnectionAuthentication
  /** The same registry under a name no service occupies, for this class's own reads. */
  private readonly authenticationRegistry: ConnectionAuthentication
  private readonly owner: Context
  private disposed = false
  private readonly interceptors = new Map<string, ConnectionRpcInterceptor>()
  private readonly fetchRoutes = new Map<string, RegisteredFetchRoute>()

  readonly allowsRemoteAuthorities: boolean

  /**
   * Provide the Host half over the active HTTP server.
   * @param ctx - owning Connection plugin context.
   * @param trustedHosts - deployment authorities accepted by the Host/Origin fence.
   */
  constructor(
    ctx: Context,
    private readonly trustedHosts: readonly string[],
  ) {
    super(ctx, 'connection')
    this.owner = ctx
    this.authenticationRegistry = ctx['connection.authentication']
    this.browserPeer = new Peer(ctx, { principal: { kind: 'owner' } })
    ctx.effect(() => async () => {
      this.disposed = true
      await this.browserPeer.dispose()
    }, 'client-connection: Peer scopes')
    this.allowsRemoteAuthorities = trustedHosts.some(isRemoteAuthority)
    ctx.on('webserver/authorize', (request, policy) => {
      const facts = { ...request, url: request.url.href }
      if (!this.isTrustedRequest(facts)) return { kind: 'deny', status: 403 }
      if (policy === 'anonymous') return { kind: 'allow' }
      const admission = this.authenticationRegistry.authenticate(facts)
      return 'rejection' in admission
        ? { kind: 'deny', status: admission.rejection }
        : { kind: 'allow', peer: admission.peer }
    })
  }

  /** Generic channel registry scoped to the Context reading this service. */
  get rpc(): HostConnectionRpc {
    const owner = this.ctx
    return {
      handle: (channel, handler) => this.register(owner, channel, handler),
      intercept: (channel, matches, handler) =>
        this.registerInterceptor(owner, channel, matches, handler),
    }
  }

  /** Exact Fetch-route registry scoped to the Context reading this service. */
  get fetch(): HostConnectionFetch {
    const owner = this.ctx
    return {
      register: route => this.registerFetchRoute(owner, route),
    }
  }

  /**
   * Apply the configured Host/Origin fence, then credential verification, for
   * another Web route.
   * @param request - request headers from the HTTP or upgrade request.
   * @param appendHeader - accepted for interface compatibility; credential
   *   verifiers own their credentials and cannot attach response headers, so
   *   no cookie refresh rides this path (the index exchange still refreshes).
   * @returns rejection status, or undefined when the request may proceed.
   */
  requestRejection(
    request: ConnectionTrustRequest,
    appendHeader?: (name: 'set-cookie', value: string) => void,
  ): ConnectionRequestRejection {
    void appendHeader
    const admission = this.admit(request)
    return 'rejection' in admission ? admission.rejection : undefined
  }

  /** Apply the carrier source policy and accept the first successful provider. */
  admit(request: ConnectionTrustRequest): PeerAdmission {
    if (!this.isTrustedRequest(request)) return { rejection: 403 }
    if (this.disposed) return { rejection: 401 }
    return this.authenticationRegistry.authenticate(request)
  }

  /** Create one in-process Peer owned by the Context that read this service. */
  createPeer(options: {
    readonly principal: Principal
    readonly interactions?: ConnectionInteractions
  }): PeerScope {
    if (this.disposed) throw new Error('connection: cannot create a Peer after disposal')
    return new Peer(this.ctx, options)
  }

  /**
   * Add the deployment's browser-launch credential to an application URL.
   * @param baseUrl - clean application URL whose authority and mount are preserved.
   * @returns the tokenized login URL, or undefined when no provider mints one.
   */
  authenticatedUrl(baseUrl: string): string | undefined {
    if (this.disposed) return undefined
    return this.authenticationRegistry.authenticatedUrl(baseUrl)
  }

  /** Check the deployment's request-source policy without credential verification. */
  private isTrustedRequest(request: ConnectionTrustRequest): boolean {
    const carrier = this.owner.get('webServer')
    return isTrustedApiRequest(request, this.trustedHosts, carrier?.host, carrier?.protocol ?? 'http:')
  }

  /**
   * Compose one shared-channel Fetch handler from exact routes and its interceptor.
   * @param channel - shared channel mounted by Connection.
   * @returns Fetch handler that selects one owner or returns 404.
   */
  createSharedFetchHandler(
    channel: '/api',
  ): ConnectionFetchHandler {
    return {
      requestBodyMode: ({ method, url }) => {
        const route = this.fetchRoutes.get(url.pathname)
        return route?.methods.has(method) === true ? route.requestBody : 'buffered'
      },
      fetch: (request, peer) => {
        const pathname = new URL(request.url).pathname
        const route = this.fetchRoutes.get(pathname)
        if (route?.methods.has(request.method) === true) {
          // Exact routes bypass Gateway access checks, so only the owner reaches them.
          // oxlint-disable-next-line typescript/no-unnecessary-condition -- other packages merge non-owner kinds into PrincipalMap.
          if (peer.principal.kind !== 'owner') return Promise.resolve(new Response('forbidden', { status: 403 }))
          return route.fetch(request)
        }
        const endpoint = endpointFromPath(channel, pathname)
        const interceptor = this.interceptors.get(channel)
        if (endpoint === undefined || interceptor === undefined || !interceptor.matches(endpoint)) {
          return Promise.resolve(new Response('not found', { status: 404 }))
        }
        return interceptor.fetchHandler.fetch(request, peer)
      },
    }
  }

  private registerFetchRoute(
    owner: Context,
    route: ConnectionFetchRoute,
  ): () => Promise<void> {
    assertFetchRoute(route)
    const registered: RegisteredFetchRoute = {
      methods: new Set(route.methods),
      requestBody: route.requestBody,
      fetch: route.fetch,
    }
    return owner.effect(() => {
      if (this.fetchRoutes.has(route.path)) {
        throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} is already registered`)
      }
      this.fetchRoutes.set(route.path, registered)
      return () => { this.fetchRoutes.delete(route.path) }
    }, `client-connection: ${route.path} Fetch route`)
  }

  private register(
    owner: Context,
    channel: string,
    handler: ConnectionRpcHandler,
  ): () => Promise<void> {
    assertChannel(channel)
    const fetchHandler = rpcFetchHandler(channel, handler, this.ctx.logger)
    const route: WebRoute = {
      kind: 'prefix',
      path: channel,
      auth: 'required',
      handler: async (req, res, peer) => {
        if (peer === undefined || res.destroyed) return
        await bridge(req, res, fetchHandler, peer)
      },
    }
    return owner.effect(() => {
      const webServer = owner.get('webServer')
      if (webServer === undefined) throw new Error('connection: RPC channels require a WebServer')
      return webServer.register(route)
    }, `client-connection: ${channel} rpc channel`)
  }

  private registerInterceptor(
    owner: Context,
    channel: string,
    matches: ConnectionRpcEndpointMatcher,
    handler: ConnectionRpcHandler,
  ): () => Promise<void> {
    if (channel !== API_PATH) {
      throw new Error(`connection: invalid shared RPC channel ${JSON.stringify(channel)}`)
    }
    const interceptor: ConnectionRpcInterceptor = {
      matches,
      fetchHandler: rpcFetchHandler(channel, handler, this.ctx.logger),
    }
    return owner.effect(() => {
      if (this.interceptors.has(channel)) {
        throw new Error(`connection: shared RPC channel ${JSON.stringify(channel)} already has an interceptor`)
      }
      this.interceptors.set(channel, interceptor)
      return () => {
        this.interceptors.delete(channel)
      }
    }, `client-connection: ${channel} rpc interceptor`)
  }
}

function rpcFetchHandler(
  channel: string,
  handler: ConnectionRpcHandler,
  logger: LoggerService,
): ConnectionFetchHandler {
  return {
    requestBodyMode: () => 'buffered',
    async fetch(request: Request, peer: PeerScope): Promise<Response> {
      const endpoint = endpointFromPath(channel, new URL(request.url).pathname)
      if (request.method !== 'POST' || endpoint === undefined) {
        return new Response('not found', { status: 404 })
      }

      const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
      if (mediaType !== 'application/json') {
        return new Response('content type must be application/json', { status: 415 })
      }

      let body: unknown
      try {
        body = JSON.parse(await decodeRequestBody(request))
      } catch (error) {
        if (error instanceof UnsupportedContentEncodingError) {
          return new Response(`unsupported content-encoding ${JSON.stringify(error.encoding)}`, { status: 415 })
        }
        if (error instanceof BodyLimitError) {
          return new Response('decompressed body exceeds the RPC limit', { status: 413 })
        }
        // The body never reached a handler, and a client reports only the
        // status: name the media type, encoding, and codec failure in the log
        // and in the response, the way the 415 arm names the encoding.
        const failure = `body is not JSON (content-type ${JSON.stringify(mediaType)}, content-encoding ${JSON.stringify(request.headers.get('content-encoding'))}): ${String(error)}`
        logger.warn(`connection: ${endpoint} ${failure}`)
        return new Response(failure, { status: 400 })
      }

      const envelope = clientRequestSchema.safeParse(body)
      if (!envelope.success) {
        return invalidEnvelopeResponse(body, envelope.error.issues)
      }
      const message: ClientRequest = envelope.data
      if (message.method !== endpoint) {
        return errorResponse(message.rpcId, {
          code: 'gateway/bad-request',
          message: `method ${JSON.stringify(message.method)} does not match endpoint ${JSON.stringify(endpoint)}`,
          details: { issues: [] },
        })
      }

      try {
        const result = await handler(endpoint, message.payload, request.signal, peer)
        return fullResponse(message.rpcId, result)
      } catch (error) {
        return new Response(`handler failure: ${String(error)}`, { status: 500 })
      }
    },
  }
}

/** A `content-encoding` this RPC bridge refuses to decode. */
class UnsupportedContentEncodingError extends Error {
  constructor(readonly encoding: string) {
    super(`unsupported content-encoding ${JSON.stringify(encoding)}`)
  }
}

/** Decompressed body outgrew {@link MAX_DECOMPRESSED_BODY_BYTES}. */
class BodyLimitError extends Error {
  constructor() {
    super('decompressed body exceeds the RPC limit')
  }
}

/**
 * Read one RPC request body, decoding the upload compression mobile browsers
 * apply on metered networks (`content-encoding: gzip`). WHATWG `fetch` never
 * decodes request bodies, so the codec runs here, at the JSON parse point
 * every `/api` RPC body reaches.
 * @param request - buffered-mode Fetch request from the HTTP bridge.
 * @returns the decompressed JSON text.
 */
async function decodeRequestBody(request: Request): Promise<string> {
  const raw = Buffer.from(await request.arrayBuffer())
  const encoding = request.headers.get('content-encoding')?.trim().toLowerCase()
  if (encoding === undefined || encoding === '' || encoding === 'identity') return raw.toString('utf8')
  if (encoding !== 'gzip' && encoding !== 'x-gzip' && encoding !== 'deflate' && encoding !== 'br') {
    throw new UnsupportedContentEncodingError(encoding)
  }
  // Sync decode: the bridge has already buffered the whole body, so the bytes
  // are in memory and a codec error is just a 400.
  const decoded = encoding === 'br'
    ? brotliDecompressSync(raw)
    : encoding === 'gzip' || encoding === 'x-gzip' ? gunzipSync(raw) : inflateDeflate(raw)
  if (decoded.byteLength > MAX_DECOMPRESSED_BODY_BYTES) throw new BodyLimitError()
  return decoded.toString('utf8')
}

/**
 * Decode one `deflate` body. `unzipSync` accepts the zlib-wrapped and gzip
 * spellings only, while some clients send the raw stream, so a failed wrapped
 * decode falls through to the raw codec.
 * @param raw - the buffered compressed bytes.
 * @returns the decompressed bytes.
 */
function inflateDeflate(raw: Buffer): Buffer {
  try {
    return unzipSync(raw)
  } catch {
    return inflateRawSync(raw)
  }
}

function invalidEnvelopeResponse(body: unknown, issues: readonly object[]): Response {
  const rawId = (body as { rpcId?: unknown } | null)?.rpcId
  const rpcId = typeof rawId === 'string' ? brandString<RpcIdType>(rawId) : INVALID_REQUEST_RPC_ID
  return errorResponse(rpcId, {
    code: 'gateway/bad-request',
    message: 'invalid client-request message',
    details: { issues },
  })
}

function endpointFromPath(channel: string, pathname: string): string | undefined {
  if (!pathname.startsWith(`${channel}/`)) return undefined
  const endpoint = pathname.slice(channel.length + 1)
  const segments = endpoint.split('/')
  if (segments.some(segment =>
    segment === '' || segment === '.' || segment === '..' || !ENDPOINT_SEGMENT_PATTERN.test(segment))) {
    return undefined
  }
  return endpoint
}

function errorResponse(rpcId: RpcIdType, error: ConnectionRpcFailure): Response {
  return fullResponse(rpcId, { ok: false, error })
}

function fullResponse(rpcId: RpcIdType, result: Awaited<ReturnType<ConnectionRpcHandler>>): Response {
  if (!result.ok) {
    const body: ConnectionServerResponse = { type: 'server-response', rpcId, result }
    return Response.json(body)
  }
  const { attachments, ...success } = result
  const body: ConnectionServerResponse = { type: 'server-response', rpcId, result: success }
  if (attachments === undefined || attachments.length === 0) return Response.json(body)
  const parts = new FormData()
  const attachmentMetadata = attachments.map((attachment, index) => {
    const part = `bytes-${index}`
    // FileSystem bytes may have SharedArrayBuffer backing, which BlobPart excludes.
    parts.set(part, new Blob([new Uint8Array(attachment.bytes)]))
    return { path: [...attachment.path], codec: 'bytes' as const, part }
  })
  parts.set('metadata', JSON.stringify({ ...body, attachments: attachmentMetadata }))
  return new Response(parts)
}

function assertChannel(channel: string): void {
  if (!CHANNEL_PATTERN.test(channel) || channel === '/api') {
    throw new Error(`connection: invalid or reserved RPC channel ${JSON.stringify(channel)}`)
  }
}

function assertFetchRoute(route: ConnectionFetchRoute): void {
  if (endpointFromPath(API_PATH, route.path) === undefined) {
    throw new Error(`connection: invalid exact Fetch route ${JSON.stringify(route.path)}`)
  }
  if (route.methods.length === 0) {
    throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} declares no methods`)
  }
  const methods = new Set(route.methods)
  if (methods.size !== route.methods.length) {
    throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} repeats a method`)
  }
}
