/**
 * Client-safe type vocabulary of the remote-access capability: the device
 * record shape, the tunnel phase this package presents, and the cordis event
 * it emits. Client-safe: nothing here reaches a Host-only symbol, so a Client
 * compilation face reads the same `remote/devices/change` and `remote/status`
 * signatures the Host emits.
 * @module @deepseek-ai/dsh-remote-access/types
 */

/** One paired device bound to a minted cookie. */
export interface DeviceRecord {
  deviceId: string
  name: string
  createdAt: number
  lastSeen: number
}

/** One paired device as presented on the control plane and the event bus. */
export type DeviceView = DeviceRecord & {
  /** Epoch time the device's 30-day inactivity window ends; daily use slides it forward. */
  expiresAt: number
}

/**
 * Lifecycle phase of this package's tunnel ownership. `stopped` means the user
 * stopped remote control: no tunnel, no pairing token, and pairing refused
 * until an explicit start. `failed` means the retry budget was exhausted.
 */
export type RemotePhase = 'disabled' | 'starting' | 'open' | 'retrying' | 'failed' | 'stopped'

/**
 * The control-plane snapshot `GET /remote/state` serves. The pairing URL rides
 * only this HTTP document: the forwarded status event omits it, because every
 * paired device may subscribe to the event bus and would otherwise be able to
 * mint a pairing for a new device.
 */
export interface RemoteControlState {
  /** Current tunnel phase. */
  phase: RemotePhase
  /** Public HTTPS URL of the open tunnel, or null when no session is open. */
  tunnelUrl: string | null
  /** Consecutive open attempts that failed since the last stable session. */
  attempt: number
  /** Epoch time the next automatic retry fires, when one is scheduled. */
  nextRetryAt: number | null
  /** Message of the most recent failed open attempt. */
  lastError: string | null
  /** Current one-time pairing URL, or null while the tunnel is not open. */
  pairUrl: string | null
  /** Epoch time the current pairing URL stops working. */
  pairExpiresAt: number | null
  /** Live device roster, newest first. */
  devices: DeviceView[]
}

/** The status event payload: the snapshot minus the pairing URL and the roster. */
export type RemoteStatusBroadcast = Pick<
  RemoteControlState,
  'phase' | 'tunnelUrl' | 'attempt' | 'nextRetryAt' | 'lastError'
>

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * The device roster changed: a device paired, was revoked, or its liveness advanced.
     * @mode emit
     * @param devices - the live roster view after the change, each record carrying its window expiry.
     */
    'remote/devices/change'(devices: DeviceView[]): void
    /**
     * The tunnel phase changed: started, opened, began retrying, failed, or was stopped.
     * @mode emit
     * @param status - the phase facts; the pairing URL stays off the bus.
     */
    'remote/status'(status: RemoteStatusBroadcast): void
  }
}
