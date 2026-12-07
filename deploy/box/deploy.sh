#!/usr/bin/env bash
# Builds the PWA and ships it to the Hetzner box:
#
#   DJINN_KEYKEEPER_URL=https://<keykeeper host> DJINN_KEYKEEPER_RELEASE=<owner/repo@vX.Y.Z> deploy/box/deploy.sh
#
# Then checks that the live page is the build that was shipped.
# Overrides: DEPLOY_HOST (an ssh host with root, default larry-hetzner),
# DJINN_DOMAIN.
set -euo pipefail
cd "$(dirname "$0")/../.."

HOST="${DEPLOY_HOST:-larry-hetzner}"
DOMAIN="${DJINN_DOMAIN:-djinn.ahrussell.com}"

node --disable-warning=ExperimentalWarning pwa/build.ts dist/pwa
# macOS ships an rsync without --chown, so ownership is fixed afterwards.
rsync -rlz --delete dist/pwa/ "$HOST:/srv/djinn/pwa/"
rsync -rlz deploy/box/docker-compose.yml deploy/box/Caddyfile "$HOST:/srv/djinn/deploy/"
ssh "$HOST" "chown -R djinn:djinn /srv/djinn && chmod -R a+rX /srv/djinn/pwa && su - djinn -c 'cd /srv/djinn/deploy && docker compose up -d && for i in 1 2 3 4 5; do docker exec djinn-web caddy reload --config /etc/caddy/Caddyfile 2>/dev/null && break; sleep 1; done'"

# Before the edge site exists the public check cannot pass; check the
# container directly instead.
want="$(cat dist/pwa/build.txt)"
if [ "${SKIP_PUBLIC_CHECK:-}" = 1 ]; then
  got="$(ssh "$HOST" "docker exec djinn-web wget -qO- http://127.0.0.1/build.txt" || true)"
  [ "$want" = "$got" ] && { echo "djinn-web serves build $want (public check skipped)"; exit 0; }
  echo "djinn-web serves build '${got:-nothing}', expected $want" >&2; exit 1
fi
got="$(curl -fsS "https://$DOMAIN/build.txt" || true)"
if [ "$want" = "$got" ]; then
  echo "live: https://$DOMAIN is build $want"
else
  echo "https://$DOMAIN serves build '${got:-nothing}', expected $want" >&2
  exit 1
fi
