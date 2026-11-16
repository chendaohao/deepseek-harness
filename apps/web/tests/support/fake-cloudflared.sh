#!/bin/sh
# Keyless remote-access fixture: plays cloudflared for dsh-remote-tunnel.
# Starts the forwarder, learns its owned port, then prints the reachable URL.
#   $1 tunnel   $2 --url   $3 http://127.0.0.1:<proxyPort>   $4 --no-autoupdate
node "$REMOTE_FIXTURE_FORWARDER" "${3##*:}" &
forwarder_pid=$!
trap 'kill "$forwarder_pid" 2>/dev/null || true' EXIT TERM INT
if [ -n "$REMOTE_FIXTURE_PORTS_FILE" ]; then
  while [ ! -f "$REMOTE_FIXTURE_PORTS_FILE" ]; do
    if ! kill -0 "$forwarder_pid" 2>/dev/null; then exit 1; fi
    sleep 0.05
  done
  public_url=$(node -e 'const ports = JSON.parse(require("node:fs").readFileSync(process.env.REMOTE_FIXTURE_PORTS_FILE, "utf8")); console.log(`https://fake-slug.trycloudflare.com:${ports.port}`)')
else
  public_url="https://fake-slug.trycloudflare.com:${REMOTE_FIXTURE_PORT:-39990}"
fi
echo '2026-08-14T00:00:00Z INF Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):'
echo "$public_url"
wait "$forwarder_pid"
