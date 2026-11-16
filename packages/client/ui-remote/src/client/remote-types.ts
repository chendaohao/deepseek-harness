/**
 * Client-side payload vocabulary of the remote-access control plane. These
 * structural types mirror the host's `DeviceView` and `RemoteControlState`
 * declarations; the browser face declares them locally so `ctx.remote.$on`
 * listeners type-check without pulling host-only modules into the client
 * bundle (the wire values are already validated by the host).
 * @module @deepseek-ai/dsh-client-ui-remote/client
 */

/** One paired device bound to a minted cookie. */
export interface RemoteDeviceRecord {
  deviceId: string
  name: string
  createdAt: number
  lastSeen: number
  /** Epoch time the device's 30-day inactivity window ends; daily use slides it forward. */
  expiresAt: number
}

/** Lifecycle phase of the host's tunnel ownership. */
export type RemotePhase = 'disabled' | 'starting' | 'open' | 'retrying' | 'failed' | 'stopped'

/** `GET /remote/state` payload. */
export interface RemoteStateResponse {
  phase: RemotePhase
  tunnelUrl: string | null
  attempt: number
  nextRetryAt: number | null
  lastError: string | null
  pairUrl: string | null
  pairExpiresAt: number | null
  devices: RemoteDeviceRecord[]
}

/** `POST /remote/pair/issue` payload. */
export interface RemotePairResponse {
  url: string
  /** Epoch time this pairing URL stops working. */
  expiresAt: number
}

/** The `remote/status` forwarded event: the phase facts without the pairing URL. */
export interface RemoteStatusEvent {
  phase: RemotePhase
  tunnelUrl: string | null
  attempt: number
  nextRetryAt: number | null
  lastError: string | null
}
