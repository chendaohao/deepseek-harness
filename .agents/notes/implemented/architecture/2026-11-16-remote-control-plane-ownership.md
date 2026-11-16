# Agent Note: The remote control plane carries the browser fence, and stop means stopped

Status: implemented

English | [中文](2026-11-16-remote-control-plane-ownership.zh.md)

## Problem

`/remote/*` minted pairing links, revoked devices, and stopped the tunnel while authenticating nothing beyond "this request did not come through the tunnel". The loopback bind was treated as the authentication decision. It is not: any page open in the desktop browser can POST to a loopback port, and over plain HTTP a browser read carries no Origin or Fetch-Metadata at all, so a rebound hostile origin could read `POST /remote/pair/issue` cross-origin, walk the returned pairing URL, and land in the owner browser session through the launch-token redirect. The same missing fence left `POST /remote/stop` reachable as a cross-site simple request, which revokes every paired device.

Three correctness gaps sat behind it:

- **Stop revoked the roster and nothing else.** The tunnel stayed up, the outstanding pairing token stayed valid, and pairing stayed open, so a QR photographed before the stop still paired a device. The panel's own copy said "stop remote control".
- **Structural persistence was fire-and-forget.** Revoke answered 200 before the roster reached disk, every write shared one `.tmp` path so two changes could interleave their bytes, and disposal did not wait for in-flight writes. A restart could resurrect a revoked device.
- **`lastSeen` never reached disk.** Only structural changes wrote, so a device used on day 29 could read back with a weeks-old `lastSeen` after a restart and be treated as nearly expired — the exact case the sliding 30-day window exists to prevent.

The tunnel lifecycle had its own holes. A failed open only logged; the panel derived "open" from "is there a session"; every successful open reset the restart counter, so a tunnel that printed its URL and dropped immediately could cycle forever; and a reopen minted a fresh pairing token while the panel kept showing the previous QR, whose token was already spent.

## Decision

**The control plane reuses the Connection fence.** Every `/remote/*` request first refuses `x-dsh-proxied` (tunnel traffic), then calls `connection.admit(req)` — the same Host/Origin/cookie fence `/api` uses — and proceeds only for `peer.principal.kind === 'owner'`. A deployment that mounts this package without the Connection row answers 403 rather than serving an unauthenticated plane; the loopback bind is not a substitute. This is a structural type in `remote-access`, not a new package dependency: the fence is read off `ctx.get('connection')`, and its two consumed members are documented on the local interface.

**Stop is a phase, not a roster operation.** `POST /remote/stop` cancels the pending retry, closes the tunnel, invalidates the outstanding pairing token, revokes every device, and enters a `stopped` phase in which the pairing gate refuses every token; reaching the public hostname again requires `POST /remote/start`. The gate takes an injected `pairingEnabled` predicate rather than inferring from device state, so the decision is made where the change happens.

**Persistence is a serialized queue with per-write temp files.** Each write names its own temp path, a snapshot lands fully before its rename, and the queue survives a failed write. Pairing, revoke, rename, and stop await their own write and answer 500 rather than durable success when it fails. Revoke, rename, and stop retain the in-memory decision so a repeated request can persist it; failed pairing removes the new device before any cookie is issued. Disposal attempts session close, proxy close, and `drain()` independently before reporting any failures. Liveness advances are persisted hourly and on every UTC day rollover, so the sliding window survives a restart; `pruneExpired` drops bindings that expired while the host was down.

**Phase facts are published once, by their owner.** `starting`/`open`/`retrying`/`failed`/`stopped` live on the Host, appear on `GET /remote/state` with the attempt count, `nextRetryAt`, and `lastError`, and are mirrored on a new `remote/status` event. A session that dies inside a 60-second stability window spends one budget unit; a longer-lived one resets the budget to zero. A failed open spends exactly one unit even though the provider both emits `failed` and rejects with the same message. The panel adopts the pairing URL whenever the phase becomes `open` — re-reading `GET /remote/state` for the code the Host minted, never minting its own — so the visible code always belongs to the current tunnel generation and the terminal QR stays live; it shows the link's remaining minutes from `pairExpiresAt` and, while retrying, the next attempt's deadline and attempt number.

**The forwarded status event does not carry the pairing URL.** Every paired device may subscribe to the event bus, so putting the URL there would let a phone mint a pairing for a new device. The URL rides only the HTTP control plane, which is owner-authenticated.

## Alternatives considered

**Add a loopback-only token to the control plane.** Rejected: it would be a second authentication vocabulary next to the Connection fence, and any page in the desktop browser could still read the token from the served HTML.

**Keep `stop` as "disconnect all devices" and rename the button.** Rejected: the user's mental model of a stop switch is that the public door closes. A rename would leave a live tunnel and a valid pairing token on a panel that says otherwise.

**Persist liveness on every touch.** Rejected: the gate runs on every relayed request, so it would put a file write in the request path. Hourly plus day-rollover keeps the worst case at one hour of lost liveness, far inside a 30-day window.

**Derive `open`/`down` from the session as before and infer retrying on the client.** Rejected: the client cannot know whether a retry is scheduled, how many attempts remain, or why the last one failed; the panel would have to guess, which is what produced the "tunnel not open" badge during a retry.

## Consequences

- A paired phone cannot manage devices or see the pairing URL: the plane is desktop-browser-only. Losing a phone still requires reaching the host.
- Revocation is immediate for HTTP and for new upgrades; an established WebSocket dies at the next 30-second re-authorization tick, not at the instant of revocation.
- `remote-tunnel/state` keeps its meaning (a session fact); `remote/status` is the owner's phase machine. Consumers that only care about session lifetime keep using the former.
- The panel's `TunnelView` union, `tunnelStatus`, and the old `remote-tunnel/state` subscription are gone; `RemoteStateResponse` now mirrors `RemoteControlState`. The forwarded-event allowlist swapped one entry.
- A `stopped` plane keeps the proxy listening, so a visitor with a stale tab still receives the pairing page rather than a connection error; only pairing itself is refused.
