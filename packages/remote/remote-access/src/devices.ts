/**
 * Device and pairing-token store of the remote-access capability: the one-time
 * pairing token and the revocable device registry behind the proxy gate.
 * @module @deepseek-ai/dsh-remote-access/devices
 */

import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dayIndex } from './secret.ts'
import type { DeviceRecord, DeviceView } from './types.ts'

/** Milliseconds a pairing token stays valid after issuance. */
export const TOKEN_TTL_MS = 15 * 60_000
/** Inactivity window after which a device binding auto-unbinds. */
export const DEVICE_INACTIVITY_MS = 30 * 86_400_000
/** Device-id length in bytes; base64url output is dot-free so it splits cleanly inside a cookie. */
const DEVICE_ID_BYTES = 16
/** Minimum seconds between liveness-change notifications per device. */
const TOUCH_NOTIFY_MIN_SECONDS = 5
/** Suffix of the private temp file one roster write lands in before its atomic rename. */
const TMP_SUFFIX = '.tmp'
/** Minimum interval between liveness-only roster writes; a day rollover always writes. */
const LIVENESS_PERSIST_MIN_MS = 60 * 60_000

/** One admission touch's outcome. */
export interface TouchResult {
  /** Whether the device is admitted: the binding exists and is inside the inactivity window. */
  readonly admitted: boolean
  /** The touch crossed a UTC day boundary: the gate re-issues the cookie's Max-Age now. */
  readonly dayRolled: boolean
}

/** One-time pairing tokens plus the persistent, revocable device roster. */
export class DeviceRegistry {
  private readonly tokens = new Map<string, number>()
  private readonly devices = new Map<string, DeviceRecord>()
  /**
   * Fired on any roster change. The boolean is true for a structural change
   * (register/revoke/revokeAll — worth persisting) and false for a liveness
   * touch. The owner wires the event bus and persistence.
   */
  onChange: ((structural: boolean) => void) | undefined
  /**
   * Fired when liveness alone advanced far enough to be worth persisting, so a
   * host restart does not roll an actively used device's `lastSeen` back to
   * its last structural write and read it as expired. The owner writes the
   * roster; this hook never means a structural change.
   */
  onLivenessPersist: (() => void) | undefined

  /** Tail of the serialized write queue. */
  private writeQueue: Promise<void> = Promise.resolve()
  /** Monotone counter naming one write's private temp file. */
  private writeSeq = 0
  /** When liveness was last handed to {@link onLivenessPersist}. */
  private livenessPersistedAt = 0

  /** @param path - optional persistence path; undefined keeps the registry in memory only. */
  constructor(private readonly path: string | undefined) {}

  /** Load persisted devices, treating a missing file as an empty roster. */
  async load(): Promise<void> {
    if (this.path === undefined) return
    let raw: string
    try {
      raw = await readFile(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      throw new Error('remote-access: device registry ' + JSON.stringify(this.path) + ' must be a JSON array')
    }
    for (const record of parsed as Array<DeviceRecord | null>) {
      if (record === null || typeof record.deviceId !== 'string' || typeof record.name !== 'string') {
        throw new Error('remote-access: device registry ' + JSON.stringify(this.path) + ' holds a malformed record')
      }
      this.devices.set(record.deviceId, record)
    }
  }

  /**
   * Persist the roster as it stands now (mode 0600 under a 0700 directory).
   *
   * Writes are serialized through one queue and each snapshot lands in its own
   * temporary file before its atomic rename, so two concurrent structural
   * changes cannot interleave their bytes into one file and the file always
   * holds one complete roster. The returned promise settles with this write's
   * own outcome; a caller that answers a request waits on it.
   * @returns a promise settling when this write has landed or failed.
   */
  persist(): Promise<void> {
    if (this.path === undefined) return Promise.resolve()
    const path = this.path
    const payload = JSON.stringify([...this.devices.values()])
    const write = this.writeQueue.then(() => writeRoster(path, payload, ++this.writeSeq))
    // The queue must survive a failed write, or one transient error would
    // reject every later write this process attempts.
    this.writeQueue = write.catch(() => {})
    return write
  }

  /**
   * Await every queued write, for teardown: a snapshot taken after disposal
   * must never lose a roster change whose request already answered.
   * @returns a promise settling once the queue drains.
   */
  async drain(): Promise<void> {
    await this.writeQueue
  }

  /**
   * Forget every minted pairing token, so a stopped control plane cannot pair
   * a device with a QR the user copied before stopping.
   */
  clearTokens(): void {
    this.tokens.clear()
  }

  /**
   * Drop devices whose inactivity window has ended, so a restarted host does
   * not resurrect a binding that already expired while it was down.
   * @param now - the current epoch time in milliseconds.
   * @returns the number of records dropped.
   */
  pruneExpired(now: number): number {
    let dropped = 0
    for (const [deviceId, record] of this.devices) {
      if (now - record.lastSeen < DEVICE_INACTIVITY_MS) continue
      this.devices.delete(deviceId)
      dropped++
    }
    return dropped
  }

  /**
   * Mint a one-time pairing token; a fresh issuance invalidates the previous one.
   * @param now - the current epoch time in milliseconds.
   * @returns the minted token.
   */
  issueToken(now: number): string {
    const token = randomBytes(32).toString('base64url')
    this.tokens.clear()
    this.tokens.set(token, now + TOKEN_TTL_MS)
    return token
  }

  /**
   * Consume a one-time pairing token; expires the entry on success and on expiry alike.
   * @param token - the token to consume.
   * @param now - the current epoch time in milliseconds.
   * @returns true when the token was valid and consumed.
   */
  consumeToken(token: string, now: number): boolean {
    const expiresAt = this.tokens.get(token)
    if (expiresAt === undefined || now >= expiresAt) return false
    this.tokens.delete(token)
    return true
  }

  /**
   * Register a paired device and return its new id.
   * @param name - the user-supplied device label.
   * @param now - the current epoch time in milliseconds.
   * @returns the new device id.
   */
  register(name: string, now: number): string {
    const deviceId = randomBytes(DEVICE_ID_BYTES).toString('base64url')
    this.devices.set(deviceId, { deviceId, name, createdAt: now, lastSeen: now })
    this.onChange?.(true)
    return deviceId
  }

  /**
   * Rename one device (a user-assigned label); returns whether it was paired.
   * @param deviceId - the device to rename.
   * @param name - the new label.
   * @returns true when the device was paired and renamed.
   */
  rename(deviceId: string, name: string): boolean {
    const record = this.devices.get(deviceId)
    if (record === undefined) return false
    record.name = name
    this.onChange?.(true)
    return true
  }

  /**
   * Whether a device id is currently paired.
   * @param deviceId - the device id to check.
   * @returns true when the device is paired.
   */
  isLive(deviceId: string): boolean {
    return this.devices.has(deviceId)
  }

  /**
   * Refresh a device's last-seen time, sliding its 30-day inactivity window;
   * a device idle past the window is unbound and denied. Notifies at most
   * once per interval, and reports UTC day rollover so the gate can refresh
   * the browser cookie's Max-Age on the response.
   * @param deviceId - the device to touch.
   * @param now - the current epoch time in milliseconds.
   * @returns the admission verdict and whether the UTC day rolled over.
   */
  touch(deviceId: string, now: number): TouchResult {
    const record = this.devices.get(deviceId)
    if (record === undefined) return { admitted: false, dayRolled: false }
    if (now - record.lastSeen >= DEVICE_INACTIVITY_MS) {
      this.devices.delete(deviceId)
      this.onChange?.(true)
      return { admitted: false, dayRolled: false }
    }
    const dayRolled = dayIndex(now) > dayIndex(record.lastSeen)
    if (now - record.lastSeen < TOUCH_NOTIFY_MIN_SECONDS * 1000 && !dayRolled) {
      return { admitted: true, dayRolled }
    }
    record.lastSeen = now
    this.onChange?.(false)
    // Liveness alone is not structural, but leaving it only in memory lets a
    // restart roll an actively used device back to its last structural write
    // and read it as expired. Persist hourly, and always on a day rollover.
    if (dayRolled || now - this.livenessPersistedAt >= LIVENESS_PERSIST_MIN_MS) {
      this.livenessPersistedAt = now
      this.onLivenessPersist?.()
    }
    return { admitted: true, dayRolled }
  }

  /**
   * Revoke one device; returns whether it was paired.
   * @param deviceId - the device to revoke.
   * @returns true when the device was paired and revoked.
   */
  revoke(deviceId: string): boolean {
    const removed = this.devices.delete(deviceId)
    if (removed) this.onChange?.(true)
    return removed
  }

  /** Revoke every paired device (pairing reset). */
  revokeAll(): void {
    if (this.devices.size === 0) return
    this.devices.clear()
    this.onChange?.(true)
  }

  /**
   * Snapshot of the live roster, newest first.
   * @returns the live device records.
   */
  snapshot(): DeviceRecord[] {
    return [...this.devices.values()].reverse()
  }

  /**
   * Snapshot of the live roster, newest first, each record carrying the
   * epoch time its inactivity window ends (lastSeen + 30 days).
   * @returns the live device views with their expiry instants.
   */
  snapshotWithExpiry(): DeviceView[] {
    return this.snapshot().map(record => ({ ...record, expiresAt: record.lastSeen + DEVICE_INACTIVITY_MS }))
  }
}

/**
 * Write one roster snapshot to a private temp file, flush it, and rename it
 * over the registry path. Each write names its own temp file, so an older
 * in-flight write cannot clobber a newer snapshot through a shared path.
 * @param path - the registry file to replace.
 * @param payload - the serialized roster.
 * @param seq - this write's sequence number, naming its temp file.
 */
async function writeRoster(path: string, payload: string, seq: number): Promise<void> {
  const dir = dirname(path)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tmp = path + '.' + String(seq) + TMP_SUFFIX
  try {
    await writeFile(tmp, payload, { mode: 0o600, flush: true })
    await rename(tmp, path)
  } catch (error) {
    // A failed write must not leave its temp file behind for the next boot to read.
    await rm(tmp, { force: true })
    throw error
  }
}
