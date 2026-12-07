#!/usr/bin/env bash
# One-time, idempotent setup of the Hetzner box for Djinn's PWA. Run as root:
#
#   ssh larry-hetzner 'bash -s' < deploy/box/bootstrap.sh
#
# Creates the `djinn` user (docker group, no sudo) and /srv/djinn, and adds
# the site to the shared edge Caddy (backup, validate, graceful reload).
# Create the DNS A record first, so the certificate issues on the first try.
#
# SKIP_EDGE=1 does everything but the edge site, for when DNS is not there yet.
#
# Overrides: DJINN_DOMAIN, EDGE_CONTAINER, EDGE_CADDYFILE, EDGE_NETWORK.
set -euo pipefail

DOMAIN="${DJINN_DOMAIN:-djinn.ahrussell.com}"
ROOT=/srv/djinn
EDGE_CONTAINER="${EDGE_CONTAINER:-backend-caddy-1}"
EDGE_CADDYFILE="${EDGE_CADDYFILE:-/opt/itwasneveryou/backend/Caddyfile}"
EDGE_NETWORK="${EDGE_NETWORK:-backend_default}"

[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
log() { printf '==> %s\n' "$*"; }

if id djinn >/dev/null 2>&1; then
  usermod -aG docker djinn
else
  log "Creating user djinn"
  useradd -m -s /bin/bash -G docker djinn
fi
install -d -o djinn -g djinn -m 755 "$ROOT" "$ROOT/deploy" "$ROOT/pwa"

if [ "${SKIP_EDGE:-}" = 1 ]; then
  echo "Skipping the edge site. Re-run without SKIP_EDGE once $DOMAIN resolves to this box."
  exit 0
fi
if ! getent ahostsv4 "$DOMAIN" | grep -q "$(curl -fsS4 https://ifconfig.me)"; then
  echo "$DOMAIN does not resolve to this box yet; create the A record first." >&2
  exit 1
fi

# The site block lives between markers so reruns replace it. The Caddyfile is
# bind-mounted into the edge container as a single file, so it is edited in
# place (same inode), never replaced with mv.
log "Configuring the edge Caddy for $DOMAIN"
docker network inspect "$EDGE_NETWORK" >/dev/null
docker inspect "$EDGE_CONTAINER" >/dev/null
[ -f "$EDGE_CADDYFILE" ]
BLOCK="# >>> djinn (managed by djinn deploy/box/bootstrap.sh; edit there) >>>
$DOMAIN {
    reverse_proxy djinn-web:80
    log {
        output stdout
        format json
    }
}
# <<< djinn <<<"
NEW="$EDGE_CADDYFILE.djinn-new"
BLOCK="$BLOCK" python3 - "$EDGE_CADDYFILE" "$NEW" <<'PY'
import os, re, sys
path, new_path = sys.argv[1], sys.argv[2]
block = os.environ["BLOCK"]
text = open(path).read()
pat = re.compile(r"# >>> djinn .*?# <<< djinn <<<", re.S)
if pat.search(text):
    new = pat.sub(lambda m: block, text, count=1)
else:
    new = text.rstrip("\n") + "\n\n" + block + "\n"
if new != text:
    open(new_path, "w").write(new)
PY
if [ -f "$NEW" ]; then
  backup="$EDGE_CADDYFILE.before-djinn-$(date +%Y%m%d-%H%M%S)"
  cp -p "$EDGE_CADDYFILE" "$backup"
  cat "$NEW" > "$EDGE_CADDYFILE"
  rm -f "$NEW"
  if ! docker exec "$EDGE_CONTAINER" caddy validate --config /etc/caddy/Caddyfile; then
    echo "edge Caddyfile failed validation; restoring $backup" >&2
    cat "$backup" > "$EDGE_CADDYFILE"
    exit 1
  fi
  docker exec "$EDGE_CONTAINER" caddy reload --config /etc/caddy/Caddyfile
  echo "    edge site added (backup: $backup)"
else
  echo "    edge site block already up to date"
fi
echo "Bootstrap complete: $DOMAIN -> djinn-web:80, files in $ROOT"
