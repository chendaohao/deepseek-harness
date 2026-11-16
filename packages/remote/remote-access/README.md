---
description: "Pairing gate, revocable device registry, loopback reverse proxy, and the URL/QR plus `/remote/*` control-plane consumer."
kind: "package-reference"
---
# @deepseek-ai/dsh-remote-access

English | [中文](README.zh.md)

## Summary

`dsh-remote-access` pairs a phone or second browser to the host's Web GUI over the tunnel `dsh-remote-tunnel` opens, and keeps that exposure fenced. One `dsh web remote: <url>` line plus a terminal QR code pairs a device (one-time token, 15-minute TTL); the paired cookie then gates every request and WebSocket upgrade, sliding forward 30 days on daily use and auto-unbinding after 30 idle days. It registers `DSH_REMOTE_URL` for shell tools and serves the `/remote/*` control plane the in-GUI panel drives. The proxy is the only public trust boundary: forwarded traffic keeps the `/api` trust fence unchanged.


## Table of Contents

- [Security Model](#security-model)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----
<a id="security-model"></a>
## Security Model

The proxy is the only public trust boundary. `GET /pair/<token>` consumes the one-time pairing token (single active, 15-minute TTL) and answers 302 with an `HttpOnly; Secure; SameSite=Strict; Path=/` cookie bound to the minted device id; every other request and upgrade must present a valid cookie whose device binding is inside its 30-day inactivity window, and admission slides the window — the first admitted request of each UTC day re-issues the cookie with a fresh 30-day `Max-Age`, so daily use never needs re-pairing, while 30 idle days auto-unbind the device — there is no Host- or address-based shortcut, because behind the tunnel every connection arrives from the loopback address and the Host header is client-controlled — else 401 with a pairing-hint page. Revoking a device (through the control plane) ends its cookie immediately: the next request answers 401, and an established WebSocket dies at the next re-authorization tick (30 s) rather than on reconnect. Pairing, revoke, rename, and stop return success only after their roster write lands; a write failure returns 500 without a durable-success claim. Revoke, rename, and stop keep the in-memory decision for retry, while failed pairing removes the device whose cookie was never issued. `--remote-reset` rotates the secret and revokes the whole roster. Failed pairing attempts count toward two bounded budgets: 10 per 10 minutes per (client address, User-Agent), plus an address-wide budget ten times larger so rotating User-Agent cannot renew attempts indefinitely; `Retry-After` names the remaining seconds, a deployment behind a trusted edge may supply its own bucket key, and a correct token always succeeds and clears both windows. Forwarded requests get their Host rewritten to the webserver's bind authority (loopback under the shipped defaults), browser-trust headers removed, forwarding headers stamped by a hop in front (`Forwarded`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Real-IP`, `True-Client-IP`, `CF-Connecting-IP`) stripped, and an `x-dsh-proxied: 1` marker stamped (inbound copies stripped), so the existing `/api` trust fence applies unchanged and the `/remote/*` control plane can tell tunnel traffic from desktop loopback; host fences in plugins outside this repository read any of those forwarding headers as a proxy hop and refuse the request, so relaying one answered 403 for a route the pairing cookie already admitted; the privileged settings/credentials/agent-preset endpoints are therefore reachable with a valid cookie — the Web UI keeps them in a per-session memory scope on non-loopback pages, and native host dialogs stay local. WebSocket upgrades pass the same gate; downstream frames arriving before the upstream handshake complete are buffered within a byte bound, and per-frame and send-queue bounds refuse flooding pairs. The tunnel lifecycle is one phase machine — `starting`, `open`, `retrying`, `failed`, `stopped` — surfaced on `GET /remote/state` with the attempt count, the next retry instant, and the last error, and mirrored on the forwarded `remote/status` event without the pairing URL; a session that exits within 60 s keeps counting toward the 5-attempt budget instead of refunding it, and an exhausted budget parks at `failed` until `POST /remote/retry`. `POST /remote/stop` revokes every device, invalidates the outstanding pairing token, closes the tunnel, and cancels the retry, so no QR copied earlier can pair; pairing stays refused until `POST /remote/start`. Each open mints exactly one pairing URL — the terminal prints it and the panel adopts the same code from `GET /remote/state` rather than minting a competing token that would invalidate the printed one — with the link's own expiry countdown; under a quick tunnel the rotated hostname forces the phone to re-pair (the pairing cookie is host-bound), while a named tunnel (`mode: named`, see [`dsh-remote-tunnel`](../remote-tunnel/README.md)) keeps the hostname stable so the sliding 30-day window survives restarts. The transport under the tunnel keeps carriers alive: the proxy relays the gateway's configurable WebSocket pings (`websocketHeartbeatIntervalMs`, default 30 s) to the visitor leg, so tunnel edges do not reap quiet connections, and it closes a relayed pair once three consecutive pings go unanswered, so a departed client stops consuming its streams.

`websocketCompression` defaults to `deflate`: the proxy negotiates `permessage-deflate` on its remote-facing WebSocket hop, compressing frames at the 1,024-byte threshold, and declines the extension on its Host-facing dial so a downlink payload is inflated once instead of deflated twice. `none` disables the remote-facing hop too. Two properties bound this: the Host-facing hop stays inside the machine even when the Web server binds a concrete interface address, because the proxy dials the address that server just bound on the same host and the kernel answers from its local routing table over loopback, so no interface carries those bytes; and none of this asserts how Cloudflare handles the separate browser-facing leg. Measured on loopback with a 1.4 MiB opening plus a 1,000-delta answer, the Host-hop change cut whole-path process CPU by about 25% while the remote-facing wire bytes were byte-identical.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the `DSH_REMOTE_URL` shell-env contribution this package registers; the shell tools own what reaches a model request.

#### KV Cache effect

None; the contribution adds one per-shell environment value and does not touch request assembly.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **UI-scoped privileged plane** — the Web UI keeps settings, credentials, and agent-preset authoring in a per-session memory scope on non-loopback pages, and native host dialogs stay local; the endpoints themselves sit behind pairing auth. Host-plane exposure behind pairing auth waits for the auth layer to earn real-world mileage.
- **One-time pairing tokens** — the QR encodes a single-use token with a 15-minute TTL; after it is consumed or expires, mint a fresh one from the in-GUI panel's refresh action or by restarting `dsh web --remote`. `--remote-reset` rotates the secret and revokes every device.
- **Control plane is desktop-browser-only** — every `/remote/*` route rejects tunnel traffic through the `x-dsh-proxied` stamp, then applies the Connection Host/Origin fence and browser authentication, and serves only an `owner` principal; a deployment without the Connection row answers 403 instead of exposing pairing issuance. A paired phone therefore cannot manage devices from the tunnel, and the plane must stay reachable only from the host machine.
- **Device revocation is not instantaneous for an established WebSocket** — an HTTP request and a new upgrade are refused immediately, and the proxy re-runs the gate every 30 s so a live relayed socket dies within that window rather than at the instant of revocation.

<a id="dev-note"></a>
### Invariant ownership

No runtime invariant companion is published because the pairing-gate and proxy state is covered end-to-end by the package's tests; no owned relation needs a boot-time recheck.

### Dev Note

<details>
<summary>Trust boundary facts</summary>

The loopback proxy is the only public trust boundary: one-time pairing tokens mint device cookies whose 30-day inactivity window slides on use (daily cookie refresh, idle auto-unbind), every request and upgrade re-checks the binding, and forwarded requests keep the `/api` trust fence intact (`x-dsh-proxied: 1` marker, browser-trust headers stripped). The carrier under the tunnel keeps alive through the gateway's configurable WebSocket ping interval (`websocketHeartbeatIntervalMs`).

</details>
