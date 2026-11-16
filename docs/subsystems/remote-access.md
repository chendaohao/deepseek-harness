# Remote Access

English | [中文](remote-access.zh.md)

The remote-access capability: a public HTTPS tunnel into the local Web GUI with phone pairing and revocable device sessions. [`dsh-remote-tunnel`](../../packages/remote/remote-tunnel) provides `ctx.remoteTunnel`, a Service that spawns a pinned, SHA-256-verified cloudflared release and resolves one `RemoteTunnelSession` per open call — the session's public URL plus idempotent teardown — while sessions report `remote-tunnel/state` facts. [`dsh-remote-access`](../../packages/remote/remote-access) consumes the tunnel and the host webserver port: the pairing secret, the revocable device registry, the loopback-only reverse proxy with its pairing gate and device-scoped cookie, the terminal URL + QR surface, and a desktop-only `/remote/*` control plane that answers only the Connection fence's owner principal (`remote/devices/change` and `remote/status` events ride the allowlist bridge; the pairing URL stays on the HTTP control plane so a paired device cannot mint one). [`dsh-client-ui-remote`](../../packages/client/ui-remote) owns the client surface: the in-GUI remote panel. It is not part of the agent loop; local and LAN behavior is unchanged while the capability stays disabled.

Source: [`packages/remote/remote-tunnel/src/index.ts`](../../packages/remote/remote-tunnel/src/index.ts) and [`packages/remote/remote-access/src/index.ts`](../../packages/remote/remote-access/src/index.ts)

## Session state

```ts type-equiv
/** Terminal or reporting facts about one tunnel session, discriminated by status. */
type RemoteTunnelState =
  | { status: 'open'; url: string }
  | { status: 'ended' }
  | { status: 'failed'; message: string }
```

```ts type-equiv
/** One live tunnel session: its public URL and its teardown. */
interface RemoteTunnelSession {
  /** Public HTTPS URL of the tunnel; stable from `open()` resolution to child exit. */
  readonly url: string
  /** Stop the tunnel child and await its exit; idempotent, safe after child exit. */
  close(): Promise<void>
}
```

A session reports `open` once its URL is ready, `ended` when the child exits (the URL stays readable but dead), and `failed` when the spawn-attempt budget is spent; `open()` rejects with the same message a final `failed` carries. The binary resolution policy, the verified download, and the pairing/cookie vocabulary live in the two package READMEs.

## Paired-client reach

A paired device reaches the same Web GUI a loopback browser reaches, with one deployment-controlled difference: its requests carry the remote-access proxy's forwarded marker, so `settings.describe` answers `writable: false` for every namespace and `settings.update`, `settings.replace`, and `settings.mutate` refuse until the deployment enables the `settingsController.forwardedWrite` config field; credential writes refuse for a forwarded caller whether or not that field is on. Loopback requests carry no marker and are never fenced, and the settings namespaces stay readable to a paired device either way.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxremotetunnel--remotetunnel"></a>

### `ctx.remoteTunnel` — `RemoteTunnel`

The remote-tunnel Service (`ctx.remoteTunnel`): resolves the cloudflared binary and opens tunnel sessions over the loopback port it is handed.

```ts cordis-catalog
/**
 * Open one tunnel session exposing the given loopback port.
 * @param port - loopback port the tunnel targets (the proxy or webserver port).
 * @returns the live session with its public URL; rejects after the attempt budget.
 */
async open(port: number): Promise<RemoteTunnelSession>
```

Source: [`packages/remote/remote-tunnel/src/index.ts`](../../packages/remote/remote-tunnel/src/index.ts)

<a id="remote-events"></a>

### `remote/*` events

<a id="remotedeviceschange--emit"></a>

#### `remote/devices/change` — emit

The device roster changed: a device paired, was revoked, or its liveness advanced.

```ts cordis-catalog
/**
 * The device roster changed: a device paired, was revoked, or its liveness advanced.
 * @mode emit
 * @param devices - the live roster view after the change, each record carrying its window expiry.
 */
'remote/devices/change'(devices: DeviceView[]): void
```

Source: [`packages/remote/remote-access/src/types.ts`](../../packages/remote/remote-access/src/types.ts)

<a id="remotestatus--emit"></a>

#### `remote/status` — emit

The tunnel phase changed: started, opened, began retrying, failed, or was stopped.

```ts cordis-catalog
/**
 * The tunnel phase changed: started, opened, began retrying, failed, or was stopped.
 * @mode emit
 * @param status - the phase facts; the pairing URL stays off the bus.
 */
'remote/status'(status: RemoteStatusBroadcast): void
```

Source: [`packages/remote/remote-access/src/types.ts`](../../packages/remote/remote-access/src/types.ts)

<a id="remote-tunnel-events"></a>

### `remote-tunnel/*` events

<a id="remote-tunnelstate--emit"></a>

#### `remote-tunnel/state` — emit

One tunnel session reported a durable fact: its public URL became ready, its child exited, or a final spawn attempt failed. `open()` rejects with the same message a final `failed` state carries.

```ts cordis-catalog
/**
 * One tunnel session reported a durable fact: its public URL became ready,
 * its child exited, or a final spawn attempt failed. `open()` rejects with
 * the same message a final `failed` state carries.
 * @mode emit
 * @param state - the discriminated session fact.
 */
'remote-tunnel/state'(state: RemoteTunnelState): void
```

Source: [`packages/remote/remote-tunnel/src/types.ts`](../../packages/remote/remote-tunnel/src/types.ts)
<!-- END GENERATED cordis-surface -->

