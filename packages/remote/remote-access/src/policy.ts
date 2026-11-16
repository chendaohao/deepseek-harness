/**
 * Request policy of the remote-access proxy: the authorization gate (a live
 * device cookie only), the /pair/<token> exchange with its failure budget
 * keyed per client bucket, and the friendly HTML pages unpaired visitors see.
 * @module @deepseek-ai/dsh-remote-access/policy
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { COOKIE_MAX_AGE_SECONDS, COOKIE_NAME, mintCookie, verifyCookie } from './secret.ts'
import type { DeviceRegistry } from './devices.ts'

/** Default pairing-attempt budget per address per window. */
const PAIR_MAX_ATTEMPTS = 10
/** Default rate-limit window for pairing attempts. */
const PAIR_WINDOW_MS = 600_000
/** Most rate-limit buckets retained before the least recently touched one is dropped. */
const PAIR_BUCKET_MAX = 4_096
/** Address-wide budget multiplier that prevents User-Agent rotation from renewing attempts indefinitely. */
const PAIR_GLOBAL_ATTEMPT_FACTOR = 10
/** Accepted pairing-token spelling: URL-safe token, bounded length. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

/** Page an unpaired or unauthenticated visitor receives instead of the app. */
export const PAIR_REQUIRED_PAGE = [
  '<!doctype html><html lang="zh"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<title>需要配对 · DeepSeek Harness</title></head>',
  '<body style="font-family:system-ui,sans-serif;display:flex;min-height:100vh;margin:0;',
  'align-items:center;justify-content:center;background:#f5f5f4;color:#1c1917">',
  '<main style="max-width:30em;padding:2em">',
  '<h1 style="font-size:1.4em">需要配对</h1>',
  '<p>此页面是 <code>dsh web --remote</code> 开启的远程入口。请在电脑端打开远程控制面板扫码，或直接访问配对链接完成配对后再访问。</p>',
  '<p>若二维码已过期，请在电脑端远程控制面板重新扫码。</p>',
  '</main></body></html>',
].join('')

/** Page answering a rate-limited pairing address. */
const PAIR_RATE_LIMITED_PAGE = [
  '<!doctype html><html lang="zh"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<title>尝试过多 · DeepSeek Harness</title></head>',
  '<body style="font-family:system-ui,sans-serif;display:flex;min-height:100vh;margin:0;',
  'align-items:center;justify-content:center;background:#f5f5f4;color:#1c1917">',
  '<main style="max-width:30em;padding:2em">',
  '<h1 style="font-size:1.4em">尝试次数过多</h1>',
  '<p>配对尝试过于频繁，请稍后再试。</p>',
  '</main></body></html>',
].join('')

/** Page answering a pairing whose device could not be persisted before cookie issuance. */
const PAIR_PERSISTENCE_FAILED_PAGE = [
  '<!doctype html><html lang="zh"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<title>配对未完成 · DeepSeek Harness</title></head>',
  '<body style="font-family:system-ui,sans-serif;display:flex;min-height:100vh;margin:0;',
  'align-items:center;justify-content:center;background:#f5f5f4;color:#1c1917">',
  '<main style="max-width:30em;padding:2em">',
  '<h1 style="font-size:1.4em">配对未完成</h1>',
  '<p>设备信息未能保存。请在电脑端刷新二维码后重试。</p>',
  '</main></body></html>',
].join('')

/** One gate verdict: admission plus the cookie echo due on the response. */
export interface AuthorizeResult {
  /** Whether the request may reach the proxied target. */
  readonly admitted: boolean
  /**
   * A Set-Cookie header value re-issuing the presented cookie with a fresh
   * Max-Age, due on the first admitted request of each UTC day. Browsers cap
   * cookie lifetimes client-side while the registry owns real expiry.
   */
  readonly cookieRefresh?: string
}

/** Decisions the proxy asks of the access policy for every request. */
export interface AccessPolicy {
  /**
   * Gate one request: only a valid device cookie whose binding is inside its
   * 30-day inactivity window admits it, and admission slides the window.
   * There is no Host- or address-based shortcut: behind the tunnel every
   * connection arrives from the loopback address and the Host header is
   * client-controlled, so loopback-shaped Hosts are as remote as any other.
   * @param req - incoming HTTP request.
   * @returns the verdict; unadmitted requests answer 401 with the pairing page.
   */
  authorize(req: IncomingMessage): AuthorizeResult
  /**
   * Answer a pairing request at /pair/<token>; never forwards.
   * @param req - incoming HTTP request.
   * @param res - response the policy owns to completion when returning true.
   * @param pathname - decoded request pathname.
   * @returns true when the path is pair-owned (answered), false to fall through.
   */
  handlePairing(req: IncomingMessage, res: ServerResponse, pathname: string): boolean
}

/** Rate-limit window state for one pairing-attempt bucket. */
interface AttemptWindow {
  /** Window start in epoch milliseconds. */
  startedAt: number
  /** Failed attempts inside the current window. */
  failures: number
}

/**
 * Build the default access policy for one master secret and device registry.
 * @param secret - the master pairing secret.
 * @param devices - the device registry pairing tokens are consumed against.
 * @param options - test-replaceable rate bounds and time/address sources.
 * @returns the policy object the proxy consults per request.
 */
export function createAccessPolicy(secret: Buffer, devices: DeviceRegistry, options: {
  pairMaxAttempts?: number
  /** Total failed attempts per client address before User-Agent rotation stops helping; defaults to 10 per-bucket budgets. */
  globalPairMaxAttempts?: number
  pairWindowMs?: number
  /**
   * Whether pairing may admit a device at all. The owner closes this when the
   * user stops remote control, so a QR copied before the stop cannot pair a
   * device afterwards. Defaults to always enabled.
   */
  pairingEnabled?: () => boolean
  /**
   * Login URL handed to a just-paired device instead of the bare `/` root:
   * the webserver's browser-auth fence is a second layer behind this gate, and
   * the returned URL's launch-token visit mints the fence cookie. Undefined
   * falls back to `/`.
   */
  indexLoginUrl?: () => string | undefined
  /**
   * Persist a newly registered device before its cookie is issued. A false or
   * rejected result cancels the pairing response and removes the unissued
   * device from memory; omitted keeps the registry memory-only.
   */
  persistPairing?: () => Promise<boolean>
  now?: () => number
  clientAddress?: (req: IncomingMessage) => string | undefined
  /**
   * Rate-limit bucket key for one pairing request. Defaults to the client
   * address plus the request's User-Agent: behind a tunnel every connection
   * arrives from one loopback address, so an address-only key would make every
   * visitor share one failure budget (a remote attacker who can reach the
   * tunnel could lock out pairing for everyone). The UA component separates
   * distinct devices behind that shared address; deployments behind a trusted
   * edge may supply a real client identifier (e.g. a validated X-Forwarded-For).
   * @param req - the pairing request.
   * @returns the bucket key, or undefined to fall back to the unknown bucket.
   */
  pairAttemptKey?: (req: IncomingMessage) => string | undefined
} = {}): AccessPolicy {
  const maxAttempts = options.pairMaxAttempts ?? PAIR_MAX_ATTEMPTS
  const globalMaxAttempts = options.globalPairMaxAttempts ?? maxAttempts * PAIR_GLOBAL_ATTEMPT_FACTOR
  const windowMs = options.pairWindowMs ?? PAIR_WINDOW_MS
  const now = options.now ?? Date.now
  const clientAddress = options.clientAddress ?? (req => req.socket.remoteAddress)
  const pairAttemptKey = options.pairAttemptKey ?? ((req: IncomingMessage) =>
    (clientAddress(req) ?? 'unknown') + '|' + (req.headers['user-agent'] ?? ''))
  const pairingEnabled = options.pairingEnabled ?? (() => true)
  // Insertion order doubles as recency: a touched bucket is re-inserted at the
  // tail, so the head is the least recently used entry when the bound trips.
  const windows = new Map<string, AttemptWindow>()
  // The UA-specific buckets preserve fairness between devices. This second,
  // address-wide table caps the total so rotating a self-reported UA cannot
  // manufacture a fresh budget on every request.
  const addressWindows = new Map<string, AttemptWindow>()

  const authorize = (req: IncomingMessage): AuthorizeResult => {
    const presented = cookieValue(req.headers.cookie)
    const deviceId = verifyCookie(secret, presented)
    const touch = deviceId === undefined ? { admitted: false, dayRolled: false } : devices.touch(deviceId, now())
    if (!touch.admitted) return { admitted: false }
    if (!touch.dayRolled || presented === undefined) return { admitted: true }
    return {
      admitted: true,
      cookieRefresh: COOKIE_NAME + '=' + presented + '; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=' + String(COOKIE_MAX_AGE_SECONDS),
    }
  }

  const handlePairing = (req: IncomingMessage, res: ServerResponse, pathname: string): boolean => {
    if (!pathname.startsWith('/pair/')) return false
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      writePage(res, 405, PAIR_REQUIRED_PAGE)
      return true
    }
    const token = pathname.slice('/pair/'.length)
    const key = pairAttemptKey(req) ?? 'unknown'
    const address = clientAddress(req) ?? 'unknown'
    const current = now()
    // A stopped control plane keeps its pairing page reachable but admits
    // nothing: the user stopped remote control, so no outstanding QR applies.
    const tokenAccepted = pairingEnabled()
      && TOKEN_PATTERN.test(token)
      && devices.consumeToken(token, current)
    // Verification runs before the limit so the legitimate owner's token always
    // succeeds; the window counts failed attempts only.
    if (!tokenAccepted) {
      const waitSeconds = Math.max(
        rateLimitedFor(windows, key, current, maxAttempts) ?? 0,
        rateLimitedFor(addressWindows, address, current, globalMaxAttempts) ?? 0,
      )
      if (waitSeconds > 0) {
        writePage(res, 429, PAIR_RATE_LIMITED_PAGE, { 'retry-after': String(waitSeconds) })
        return true
      }
      recordFailure(windows, key, current)
      recordFailure(addressWindows, address, current)
      writePage(res, 401, PAIR_REQUIRED_PAGE)
      return true
    }
    windows.delete(key)
    addressWindows.delete(address)
    const deviceId = devices.register(deviceName(req.headers['user-agent']), now())
    const complete = (): void => {
      const value = mintCookie(secret, deviceId)
      res.writeHead(302, {
        // The Location carries the process launch token: no cache, no referrer.
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        location: options.indexLoginUrl?.() ?? '/',
        'set-cookie': COOKIE_NAME + '=' + value + '; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=' + String(COOKIE_MAX_AGE_SECONDS),
      })
      res.end()
    }
    const fail = (): void => {
      // No cookie left this process, so removing the new record cannot restore
      // authority to anyone. A later QR starts with a clean roster and token.
      devices.revoke(deviceId)
      writePage(res, 500, PAIR_PERSISTENCE_FAILED_PAGE, { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
    }
    const persist = options.persistPairing
    if (persist === undefined) complete()
    else {
      void persist().then((persisted) => { if (persisted) complete(); else fail() }, fail).catch((error: unknown) => {
        // A late response-socket failure has no second response channel left.
        res.destroy(error instanceof Error ? error : new Error(String(error)))
      })
    }
    return true
  }

  /**
   * Seconds the caller must wait before its next attempt, or undefined when it
   * is still inside its budget. `Retry-After` is defined in seconds, so the
   * remaining window is what the header carries.
   */
  const rateLimitedFor = (table: Map<string, AttemptWindow>, key: string, current: number, limit: number): number | undefined => {
    const window = table.get(key)
    if (window === undefined) return undefined
    const elapsed = current - window.startedAt
    if (elapsed >= windowMs) {
      table.delete(key)
      return undefined
    }
    if (window.failures < limit) return undefined
    return Math.max(1, Math.ceil((windowMs - elapsed) / 1_000))
  }

  const recordFailure = (table: Map<string, AttemptWindow>, key: string, current: number): void => {
    const window = table.get(key)
    if (window === undefined || current - window.startedAt >= windowMs) {
      // Re-inserting an existing key moves it to the recent tail of the map.
      table.delete(key)
      if (table.size >= PAIR_BUCKET_MAX) {
        const oldest = table.keys().next()
        if (!oldest.done) table.delete(oldest.value)
      }
      table.set(key, { startedAt: current, failures: 1 })
      return
    }
    window.failures++
  }

  return { authorize, handlePairing }
}

/**
 * The dsh_remote value out of a Cookie header, when present.
 * @param header - the raw Cookie header of a request.
 * @returns the cookie value, or undefined when the header carries none.
 */
export function cookieValue(header: string | undefined): string | undefined {
  if (header === undefined) return undefined
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=')
    if (name === COOKIE_NAME) return rest.join('=')
  }
  return undefined
}

/**
 * Short display name for a newly paired device, derived from its user agent:
 * the device family (or OS) plus the browser, so a roster of phones is
 * distinguishable at a glance. Unknown agents fall back to 'mobile'/'desktop'.
 * @param ua - the pairing request's User-Agent header, if any.
 * @returns a human-readable device label.
 */
export function deviceName(ua: string | undefined): string {
  if (ua === undefined) return 'mobile'
  const os = /iPhone/i.test(ua) ? 'iPhone'
    : /iPad/i.test(ua) ? 'iPad'
      : /Android/i.test(ua) ? 'Android'
        : /Windows/i.test(ua) ? 'Windows'
          : /Macintosh|Mac OS X/i.test(ua) ? 'macOS'
            : /Linux/i.test(ua) ? 'Linux'
              : /mobi/i.test(ua) ? 'mobile'
                : 'desktop'
  const browser = /Edg\//i.test(ua) ? 'Edge'
    : /Chrome\//i.test(ua) ? 'Chrome'
      : /Firefox\//i.test(ua) ? 'Firefox'
        : /Safari\//i.test(ua) || /Version\//i.test(ua) ? 'Safari'
          : undefined
  return browser === undefined ? os : `${os} · ${browser}`
}

/** Write one HTML page with a trailing-newline-safe byte length. */
function writePage(res: ServerResponse, status: number, body: string, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    ...extraHeaders,
  })
  res.end(body)
}
