/**
 * Desktop remote-control panel: tunnel phase badge, pairing QR with its
 * lifetime, device roster with per-device revocation, and the start/stop
 * action. State comes from the remote-access control plane (`/remote/*` HTTP
 * routes) plus the forwarded `remote/devices/change` and `remote/status`
 * events while the panel is open. Mounted only while the owning settings
 * section is shown, so the fetch + subscriptions live exactly its lifetime.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ClientRemote } from '@deepseek-ai/dsh-api-remotes/client'
import type {
  RemoteDeviceRecord, RemotePairResponse, RemotePhase, RemoteStateResponse, RemoteStatusEvent,
} from './remote-types.ts'
import css from './RemotePanel.module.css'

/** Milliseconds without a liveness touch before a device reads offline. */
const DEVICE_ONLINE_WINDOW_MS = 5 * 60_000
/** Ticker cadence for the pairing-link countdown. */
const COUNTDOWN_TICK_MS = 1_000

/** Whether a device record's liveness is within the online window. */
function isOnline(record: RemoteDeviceRecord, now: number): boolean {
  return now - record.lastSeen < DEVICE_ONLINE_WINDOW_MS
}

/** Whole days until the device's inactivity window ends, floored at zero. */
function expiryDaysLeft(record: RemoteDeviceRecord, now: number): number {
  return Math.max(0, Math.floor((record.expiresAt - now) / 86_400_000))
}

/** Whole minutes until the pairing link expires, floored at zero. */
function minutesLeft(expiresAt: number, now: number): number {
  return Math.max(0, Math.ceil((expiresAt - now) / 60_000))
}

/** Locale key naming each resolved tunnel phase. */
const PHASE_LABEL_KEY = {
  disabled: 'tunnel.disabled',
  starting: 'tunnel.starting',
  open: 'tunnel.open',
  retrying: 'tunnel.retrying',
  failed: 'tunnel.failed',
  stopped: 'tunnel.stopped',
} as const satisfies Record<RemotePhase, string>

/** The panel's injected props: the remote client plus the locale seat. */
export interface RemotePanelProps {
  /** Host-connection remote client for the forwarded-event subscriptions. */
  remote: ClientRemote
  /** The locale-bound translate seat of the `settings.remote` namespace. */
  t: TranslateNS<'settings.remote'>
}

/**
 * Render the remote-control panel body.
 * @param props - {@link RemotePanelProps}.
 * @returns the panel body tree.
 */
export function RemotePanel({ remote, t }: RemotePanelProps) {
  const [phase, setPhase] = useState<RemotePhase | null>(null)
  const [devices, setDevices] = useState<RemoteDeviceRecord[]>([])
  const [pairUrl, setPairUrl] = useState<string | null>(null)
  const [pairExpiresAt, setPairExpiresAt] = useState<number | null>(null)
  const [pairBusy, setPairBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [lastError, setLastError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [nextRetryAt, setNextRetryAt] = useState<number | null>(null)
  const [copied, setCopied] = useState(false)
  const [confirmingStop, setConfirmingStop] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [starting, setStarting] = useState(false)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [draftName, setDraftName] = useState('')
  const [now, setNow] = useState(() => Date.now())
  const aliveRef = useRef(true)
  // Every live phase or newer read invalidates older responses. Without this
  // sequence, a slow pre-reopen snapshot can paint its already-spent QR after
  // the new generation's state has landed.
  const readVersionRef = useRef(0)
  // Roster events have their own sequence: a late state snapshot may still
  // supply phase/QR facts, but must not overwrite a newer device list.
  const devicesVersionRef = useRef(0)

  /** Adopt one status frame's phase facts. */
  const adoptStatus = useCallback((status: RemoteStatusEvent): void => {
    readVersionRef.current++
    setPhase(status.phase)
    setLastError(status.lastError)
    setAttempt(status.attempt)
    setNextRetryAt(status.nextRetryAt)
    setPairUrl(null)
    setPairExpiresAt(null)
    setPairBusy(false)
  }, [])

  /** Mint a fresh one-time pairing URL; the host invalidates the previous token. */
  const refreshPair = useCallback(async (): Promise<void> => {
    const version = ++readVersionRef.current
    setPairBusy(true)
    try {
      const res = await fetch('/remote/pair/issue', { method: 'POST' })
      if (!res.ok) throw new Error(`remote/pair/issue: HTTP ${String(res.status)}`)
      const data = await res.json() as RemotePairResponse
      if (!aliveRef.current || readVersionRef.current !== version) return
      setPairUrl(data.url)
      setPairExpiresAt(data.expiresAt)
      setError(null)
    } catch {
      if (aliveRef.current && readVersionRef.current === version) setError(t('pair.unavailable'))
    } finally {
      if (aliveRef.current && readVersionRef.current === version) setPairBusy(false)
    }
  }, [t])

  /**
   * Adopt the pairing URL the Host minted when it opened this tunnel.
   *
   * Minting one here instead would fight the terminal QR for the registry's
   * single active token: the printed code would go dead the moment the panel
   * rendered. `GET /remote/state` reads the code the Host already minted for
   * this generation, and only a phase that reports no code at all falls back to
   * an explicit mint.
   */
  const adoptPairUrl = useCallback(async (): Promise<void> => {
    const version = ++readVersionRef.current
    const devicesVersion = devicesVersionRef.current
    try {
      const res = await fetch('/remote/state')
      if (!res.ok) throw new Error(`remote/state: HTTP ${String(res.status)}`)
      const data = await res.json() as RemoteStateResponse
      if (!aliveRef.current || readVersionRef.current !== version) return
      if (devicesVersionRef.current === devicesVersion) setDevices(data.devices)
      if (data.pairUrl !== null) {
        setPairUrl(data.pairUrl)
        setPairExpiresAt(data.pairExpiresAt)
        return
      }
      if (data.phase === 'open') await refreshPair()
    } catch {
      if (aliveRef.current && readVersionRef.current === version) setError(t('load.error'))
    }
  }, [refreshPair, t])

  useEffect(() => {
    aliveRef.current = true
    const version = ++readVersionRef.current
    const devicesVersion = devicesVersionRef.current
    void fetch('/remote/state').then(async (res) => {
      if (!res.ok) throw new Error(`remote/state: HTTP ${String(res.status)}`)
      const data = await res.json() as RemoteStateResponse
      if (!aliveRef.current || readVersionRef.current !== version) return
      setPhase(data.phase)
      setLastError(data.lastError)
      setAttempt(data.attempt)
      setNextRetryAt(data.nextRetryAt)
      if (devicesVersionRef.current === devicesVersion) setDevices(data.devices)
      if (data.pairUrl !== null) {
        setPairUrl(data.pairUrl)
        setPairExpiresAt(data.pairExpiresAt)
      } else if (data.phase === 'open') {
        void refreshPair()
      }
    }).catch(() => {
      if (aliveRef.current && readVersionRef.current === version) setError(t('load.error'))
    })
    const offDevices = remote.$on('remote/devices/change', (next) => {
      if (!aliveRef.current) return
      devicesVersionRef.current++
      setDevices(next)
    })
    const offStatus = remote.$on('remote/status', (status) => {
      if (!aliveRef.current) return
      adoptStatus(status)
      // The tunnel reopened: its previous pairing token is spent, and the Host
      // minted this generation's code when it opened. Adopting it keeps the
      // panel and the terminal QR on the same live token.
      if (status.phase === 'open') void adoptPairUrl()
    })
    return () => {
      aliveRef.current = false
      offDevices()
      offStatus()
    }
  }, [remote, refreshPair, adoptPairUrl, adoptStatus, t])

  // One ticker drives every time-derived label (device liveness, expiry days,
  // and the pairing countdown), so none of them freezes while the page is open.
  useEffect(() => {
    const timer = window.setInterval(() => { setNow(Date.now()) }, COUNTDOWN_TICK_MS)
    return () => { window.clearInterval(timer) }
  }, [])

  const copyLink = useCallback(async (): Promise<void> => {
    /* v8 ignore next -- the copy seat is disabled while pairUrl is null; this guard only narrows the closure for writeClipboard */
    if (pairUrl === null) return
    if (await writeClipboard(pairUrl)) {
      setCopied(true)
      window.setTimeout(() => { setCopied(false) }, 1200)
      return
    }
    setError(t('copy.error'))
  }, [pairUrl, t])

  const stopRemote = useCallback(async (): Promise<void> => {
    setConfirmingStop(false)
    setStopping(true)
    try {
      const res = await fetch('/remote/stop', { method: 'POST' })
      if (!res.ok) throw new Error(`remote/stop: HTTP ${String(res.status)}`)
      if (!aliveRef.current) return
      readVersionRef.current++
      setPhase('stopped')
      setPairUrl(null)
      setPairExpiresAt(null)
      devicesVersionRef.current++
      setDevices([])
      setError(null)
    } catch {
      if (aliveRef.current) setError(t('stop.error'))
    } finally {
      if (aliveRef.current) setStopping(false)
    }
  }, [t])

  const startRemote = useCallback(async (): Promise<void> => {
    setStarting(true)
    try {
      const res = await fetch('/remote/start', { method: 'POST' })
      if (!res.ok) throw new Error(`remote/start: HTTP ${String(res.status)}`)
      if (aliveRef.current) setError(null)
    } catch {
      if (aliveRef.current) setError(t('load.error'))
    } finally {
      if (aliveRef.current) setStarting(false)
    }
  }, [t])

  const retryTunnel = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch('/remote/retry', { method: 'POST' })
      if (!res.ok) throw new Error(`remote/retry: HTTP ${String(res.status)}`)
      if (aliveRef.current) setError(null)
    } catch {
      if (aliveRef.current) setError(t('load.error'))
    }
  }, [t])

  const revokeDevice = useCallback(async (deviceId: string): Promise<void> => {
    setConfirmRevokeId(null)
    setRevokingId(deviceId)
    try {
      const res = await fetch(`/remote/devices/${encodeURIComponent(deviceId)}/revoke`, { method: 'POST' })
      if (!res.ok) throw new Error(`remote/devices/revoke: HTTP ${String(res.status)}`)
      if (aliveRef.current) setError(null)
    } catch {
      if (aliveRef.current) setError(t('device.revokeError'))
    } finally {
      if (aliveRef.current) setRevokingId(null)
    }
  }, [t])

  const startRename = useCallback((device: RemoteDeviceRecord): void => {
    setRenamingId(device.deviceId)
    setDraftName(device.name)
  }, [])

  const cancelRename = useCallback((): void => {
    setRenamingId(null)
    setDraftName('')
  }, [])

  const saveRename = useCallback(async (): Promise<void> => {
    const deviceId = renamingId
    const name = draftName.trim()
    if (deviceId === null || name === '') return
    try {
      const res = await fetch(`/remote/devices/${encodeURIComponent(deviceId)}/rename?name=${encodeURIComponent(name)}`, { method: 'POST' })
      if (!res.ok) throw new Error(`remote/devices/rename: HTTP ${String(res.status)}`)
      if (aliveRef.current) {
        setRenamingId(null)
        setDraftName('')
        setError(null)
      }
    } catch {
      if (aliveRef.current) setError(t('device.renameError'))
    }
  }, [renamingId, draftName, t])

  const badgeClass = phase === 'open' ? css.badgeOpen
    : phase === 'failed' || phase === 'retrying' ? css.badgeFailed
      : css.badgeDown
  // Every phase names its own badge; `null` is the pre-snapshot state, which is
  // still loading rather than any resolved phase.
  const badgeLabel = phase === null ? t('loading') : t(PHASE_LABEL_KEY[phase])
  const pairMinutes = pairExpiresAt === null ? 0 : minutesLeft(pairExpiresAt, now)
  const pairExpired = pairExpiresAt !== null && pairMinutes === 0
  // A scheduled retry carries its own deadline, so the badge says when the next
  // attempt lands instead of leaving the reader with a bare "Retrying".
  const retrySeconds = nextRetryAt === null ? 0 : Math.max(0, Math.ceil((nextRetryAt - now) / 1_000))
  // A stopped plane is the only state whose action is "start again"; `failed`
  // carries its own retry seat in the status row, and `disabled` explains itself.
  const canStart = phase === 'stopped'

  return (
    <div className={css.panel}>
      <div className={css.statusRow}>
        <span className={badgeClass} role="status" aria-live="polite">
          {badgeLabel}
          {phase === 'retrying' && retrySeconds > 0
            ? t('tunnel.retryIn', { seconds: retrySeconds, attempt: Math.max(1, attempt) })
            : ''}
        </span>
        {(phase === 'failed') && (
          <button type="button" className={css.actionButton} onClick={() => { void retryTunnel() }}>
            {t('retry')}
          </button>
        )}
      </div>

      {lastError !== null && phase === 'failed' && (
        <p className={css.errorDetail}>{lastError}</p>
      )}
      {phase === 'disabled' && <p className={css.hint}>{t('tunnel.disabledHint')}</p>}
      {phase === 'stopped' && <p className={css.hint}>{t('stopped.hint')}</p>}
      {error !== null && <p className={css.error} role="alert">{error}</p>}

      <section className={css.qrSection}>
        <h3 className={css.sectionTitle}>{t('scan.label')}</h3>
        {pairUrl !== null && !pairExpired ? (
          <>
            <QRCodeSVG value={pairUrl} title={t('qr.alt')} size={200} className={css.qr} />
            <p className={css.hint}>{t('pair.expires', { minutes: pairMinutes })}</p>
          </>
        ) : (
          <div className={css.qrPlaceholder}>
            {pairExpired ? t('pair.expired') : phase === 'open' ? t('loading') : t('pair.unavailable')}
          </div>
        )}
        <div className={css.qrActions}>
          <button
            type="button"
            className={css.actionButton}
            disabled={pairBusy || phase !== 'open'}
            onClick={() => { void refreshPair() }}
          >
            {t('refreshQr')}
          </button>
          <button
            type="button"
            className={css.actionButton}
            disabled={pairUrl === null || pairExpired}
            onClick={() => { void copyLink() }}
          >
            {copied ? t('copied') : t('copyLink')}
          </button>
        </div>
        <p className={css.hint}>{t('pair.permission')}</p>
      </section>

      <section className={css.devicesSection}>
        <h3 className={css.sectionTitle}>{t('devices.title')}</h3>
        {devices.length === 0 ? (
          <p className={css.devicesEmpty}>{t('devices.empty')}</p>
        ) : (
          <ul className={css.deviceList}>
            {devices.map(device => (
              <li key={device.deviceId} className={css.deviceRow}>
                {renamingId === device.deviceId ? (
                  <>
                    <input
                      type="text"
                      className={css.renameInput}
                      aria-label={t('device.rename')}
                      value={draftName}
                      maxLength={40}
                      autoFocus
                      onChange={(event) => { setDraftName(event.target.value) }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') { event.preventDefault(); void saveRename() }
                        if (event.key === 'Escape') cancelRename()
                      }}
                    />
                    <button
                      type="button"
                      className={css.actionButton}
                      disabled={draftName.trim() === ''}
                      onClick={() => { void saveRename() }}
                    >
                      {t('device.renameSave')}
                    </button>
                    <button type="button" className={css.actionButton} onClick={cancelRename}>
                      {t('device.renameCancel')}
                    </button>
                  </>
                ) : confirmRevokeId === device.deviceId ? (
                  <>
                    <span className={css.stopConfirm}>{t('device.revokeConfirm', { name: device.name })}</span>
                    <button
                      type="button"
                      className={css.revokeButton}
                      disabled={revokingId === device.deviceId}
                      onClick={() => { void revokeDevice(device.deviceId) }}
                    >
                      {t('device.revokeConfirmAction')}
                    </button>
                    <button type="button" className={css.actionButton} onClick={() => { setConfirmRevokeId(null) }}>
                      {t('cancel')}
                    </button>
                  </>
                ) : (
                  <>
                    <span className={css.deviceName}>{device.name}</span>
                    <button
                      type="button"
                      className={css.renameButton}
                      onClick={() => { startRename(device) }}
                    >
                      {t('device.rename')}
                    </button>
                    <span className={css.deviceStatus}>
                      {isOnline(device, now) ? t('device.online') : t('device.offline')}
                      {' · '}
                      {t('device.expiry', { days: expiryDaysLeft(device, now) })}
                    </span>
                    <button
                      type="button"
                      className={css.revokeButton}
                      disabled={revokingId === device.deviceId}
                      onClick={() => { setConfirmRevokeId(device.deviceId) }}
                    >
                      {t('device.revoke')}
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <div className={css.stopRow}>
        {canStart ? (
          <button
            type="button"
            className={css.actionButton}
            disabled={starting}
            onClick={() => { void startRemote() }}
          >
            {t('start')}
          </button>
        ) : phase === 'disabled' ? (
          <button type="button" className={css.actionButton} disabled>
            {t('start')}
          </button>
        ) : confirmingStop ? (
          <>
            <span className={css.stopConfirm}>{t('stop.confirm')}</span>
            <button type="button" className={css.stopButton} disabled={stopping} onClick={() => { void stopRemote() }}>
              {t('stop.confirmAction')}
            </button>
            <button type="button" className={css.actionButton} onClick={() => { setConfirmingStop(false) }}>
              {t('cancel')}
            </button>
          </>
        ) : (
          <button
            type="button"
            className={css.stopButton}
            disabled={stopping || phase === null}
            onClick={() => { setConfirmingStop(true) }}
          >
            {t('stop')}
          </button>
        )}
      </div>
    </div>
  )
}
