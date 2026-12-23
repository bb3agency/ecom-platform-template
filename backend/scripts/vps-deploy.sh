#!/usr/bin/env bash
# =============================================================================
# vps-deploy.sh — VPS-side deploy script for automated CI/CD
#
# Executed locally by the self-hosted GitHub Actions runner installed on this VPS.
# The runner pulls the job from GitHub via outbound HTTPS and runs this script
# directly — no inbound SSH connection is opened.
#
# Should NOT be run manually during a live store incident — use
# the ops system restart flow instead (POST /api/v1/ops/system/restart).
#
# Usage:
#   bash scripts/vps-deploy.sh <CLIENT_PATH> <COMMIT_SHA>
#
# Arguments:
#   CLIENT_PATH  Absolute path to the client backend directory on VPS
#                e.g. /var/www/foodstore/backend
#   COMMIT_SHA   The git commit SHA that CI validated (for verification)
#
# Requirements on VPS:
#   - Self-hosted GitHub Actions runner installed and registered (see §22)
#   - git, docker, docker compose plugin
#   - .env is already present at CLIENT_PATH (never written by this script)
# =============================================================================

set -euo pipefail

CLIENT_PATH="${1:?CLIENT_PATH argument is required}"
EXPECTED_SHA="${2:?COMMIT_SHA argument is required}"
# Backend boot does more than start a server: it decrypts and applies the Ops DB config
# overlay, warms the Prisma engine, and on a release carrying a migration also waits behind
# migrate-on-boot. The old 30×2s = 60s window was shorter than that on a shared VPS, so the
# deploy job went RED on every migration release while the container became healthy moments
# later — training operators to ignore red deploys. 90×2s = 3 min covers a cold migrate boot;
# a genuinely broken deploy still fails, just two minutes later.
HEALTH_RETRIES=90
HEALTH_INTERVAL=2

# Directory of THIS script — used to source helpers from scripts/lib/. Resolved before
# any `cd`, so it stays correct regardless of the runner's working directory.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

log() { echo "[deploy] $(date -u '+%Y-%m-%dT%H:%M:%SZ') $*"; }
fail() { echo "[deploy] ERROR: $*" >&2; exit 1; }

# Self-hosted runner systemd jobs often have a minimal PATH (no global npx).
# After npm ci, always prefer the project-local Prisma CLI.
run_host_prisma() {
  local cli="$CLIENT_PATH/node_modules/.bin/prisma"
  if [ -x "$cli" ]; then
    "$cli" "$@"
    return 0
  fi
  if command -v npx >/dev/null 2>&1; then
    npx prisma "$@"
    return 0
  fi
  if command -v npm >/dev/null 2>&1; then
    npm exec -- prisma "$@"
    return 0
  fi
  fail "Prisma CLI not found. Run npm ci in $CLIENT_PATH first."
}

# ---------------------------------------------------------------------------
# 0. Validate environment
# ---------------------------------------------------------------------------
log "Starting deploy to $CLIENT_PATH (expected SHA: $EXPECTED_SHA)"

[ -d "$CLIENT_PATH" ] || fail "Client path not found: $CLIENT_PATH"
[ -f "$CLIENT_PATH/.env" ] || fail ".env not found at $CLIENT_PATH — deploy aborted. Secrets must be present on VPS."
[ -f "$CLIENT_PATH/docker-compose.yml" ] || fail "docker-compose.yml not found at $CLIENT_PATH"

cd "$CLIENT_PATH"
GIT_ROOT=$(git rev-parse --show-toplevel 2>/dev/null || echo "$CLIENT_PATH")

COMPOSE_FILES=(-f docker-compose.yml -f docker-compose.prod.yml)
[ -f docker-compose.prod.yml ] || fail "docker-compose.prod.yml not found — required for VPS (host Postgres)"
COMPOSE_PROJECT="${CLIENT_ID:-$(grep -E '^CLIENT_ID=' .env | cut -d= -f2 | tr -d '[:space:]')}"
[ -n "$COMPOSE_PROJECT" ] || COMPOSE_PROJECT="client-backend"

# ---------------------------------------------------------------------------
# 1. Pull latest code from main
# ---------------------------------------------------------------------------
log "Pulling latest code from git root: $GIT_ROOT"
cd "$GIT_ROOT"
git fetch origin main
git checkout main 2>/dev/null || git checkout -B main origin/main
git pull origin main --ff-only

# Verify the pulled commit matches what CI validated
CURRENT_SHA=$(git rev-parse HEAD)
cd "$CLIENT_PATH"
if [ "$CURRENT_SHA" != "$EXPECTED_SHA" ]; then
  fail "SHA mismatch after pull. Expected $EXPECTED_SHA, got $CURRENT_SHA. Aborting deploy."
fi
log "SHA verified: $CURRENT_SHA"

# ---------------------------------------------------------------------------
# 1.25 Install lockfile-pinned dependencies (prevents Prisma CLI drift)
# ---------------------------------------------------------------------------
log "Installing lockfile-pinned dependencies..."
npm ci

# ---------------------------------------------------------------------------
# 1.5 Strict env preflight before build/swap
# ---------------------------------------------------------------------------
log "Running strict env preflight..."
node scripts/verify-client-bootstrap-env.mjs

# ---------------------------------------------------------------------------
# 1.75 Sweep Dead/orphan containers from previous deploys
#
# Why: When Docker images are replaced (every deploy rebuilds backend/workers),
# the old containers occasionally end up in the `Dead` state instead of being
# cleanly removed — usually because an `image prune` reaped the underlying
# image while the container record still referenced it. These tombstones live
# in /var/lib/docker/containers/<id>/ and keep showing up in
# `docker ps -a --filter label=com.docker.compose.project=<this>`. Subsequent
# `docker compose up` runs then enter a broken rename-on-recreate path:
# they rename the ghost to `<old-id>_<service>`, create a new canonical
# container, and finally try to also start the original ghost ID — which
# Docker can't find, and CD fails with exit code 1 even though the new
# canonical containers are live.
#
# This step finds every Dead container for the current compose project,
# force-removes them, and (when running with sudo) drops their on-disk
# directory so the Docker daemon's next scan doesn't reintroduce the
# tombstone. If a tombstone CANNOT be cleaned (no sudo, no daemon restart
# permission), this step ABORTS the deploy with explicit recovery
# instructions — silently proceeding here is what produces the
# "phantom container kept trying to start" failure mode that wastes 10+
# minutes of every deploy.
# ---------------------------------------------------------------------------
log "Sweeping Dead/orphan containers for project=$COMPOSE_PROJECT..."

# Snapshot the set of stale containers before doing anything destructive.
STALE_BEFORE="$( {
  docker ps -a --filter "label=com.docker.compose.project=$COMPOSE_PROJECT" --filter "status=dead"    --format '{{.ID}}' 2>/dev/null || true
  docker ps -a --filter "label=com.docker.compose.project=$COMPOSE_PROJECT" --filter "status=exited"  --format '{{.ID}}' 2>/dev/null || true
  docker ps -a --filter "label=com.docker.compose.project=$COMPOSE_PROJECT" --filter "status=created" --format '{{.ID}}' 2>/dev/null || true
  docker ps -a --filter "label=com.docker.compose.project=$COMPOSE_PROJECT" --filter "status=removing" --format '{{.ID}}' 2>/dev/null || true
} | awk 'NF' | sort -u)"

if [ -n "$STALE_BEFORE" ]; then
  log "Found stale containers for this project:"
  echo "$STALE_BEFORE" | sed 's/^/    /'

  echo "$STALE_BEFORE" | while read -r cid; do
    [ -z "$cid" ] && continue
    STATUS="$(docker inspect -f '{{.State.Status}}' "$cid" 2>/dev/null || echo unknown)"
    FULL_ID="$(docker inspect -f '{{.Id}}' "$cid" 2>/dev/null || echo "$cid")"
    log "  - $cid (status=$STATUS) — removing"
    docker rm -f "$cid" >/dev/null 2>&1 || true
    # Drop the on-disk container directory if it survived the rm.
    # /var/lib/docker/containers/<full-id>/ is what makes Dead containers
    # persistent across `docker rm -f` — the runtime record is gone but
    # the directory survives until removed (root-owned).
    if [ -d "/var/lib/docker/containers/$FULL_ID" ]; then
      if [ "$(id -u)" -eq 0 ]; then
        rm -rf "/var/lib/docker/containers/$FULL_ID" 2>/dev/null || true
      else
        sudo -n rm -rf "/var/lib/docker/containers/$FULL_ID" 2>/dev/null || true
      fi
    fi
  done

  # Verify the sweep actually cleared the tombstones. If not, abort: we'd
  # rather fail the deploy here with explicit instructions than press on
  # and hit the rename-on-recreate failure later (which exits 1 anyway but
  # with a misleading "No such container" trace).
  STALE_AFTER="$( {
    docker ps -a --filter "label=com.docker.compose.project=$COMPOSE_PROJECT" --filter "status=dead"     --format '{{.ID}}' 2>/dev/null || true
    docker ps -a --filter "label=com.docker.compose.project=$COMPOSE_PROJECT" --filter "status=exited"   --format '{{.ID}}' 2>/dev/null || true
    docker ps -a --filter "label=com.docker.compose.project=$COMPOSE_PROJECT" --filter "status=created"  --format '{{.ID}}' 2>/dev/null || true
    docker ps -a --filter "label=com.docker.compose.project=$COMPOSE_PROJECT" --filter "status=removing" --format '{{.ID}}' 2>/dev/null || true
  } | awk 'NF' | sort -u)"

  if [ -n "$STALE_AFTER" ]; then
    log "ERROR: Tombstone containers still present after sweep:"
    echo "$STALE_AFTER" | sed 's/^/    /'
    log ""
    log "These are Dead/Exited containers whose on-disk metadata at"
    log "/var/lib/docker/containers/<id>/ survived 'docker rm -f' because the CI"
    log "runner does not have passwordless sudo to delete those directories."
    log ""
    log "Recovery (run ONCE on the VPS as a user with sudo):"
    log ""
    log "  cd $CLIENT_PATH"
    log "  bash scripts/cleanup-stale-compose-state.sh $COMPOSE_PROJECT"
    log ""
    log "That script will remove the tombstones, restart the Docker daemon to"
    log "refresh its container index, and bring back live containers via"
    log "restart: unless-stopped. After it completes, re-run this deploy."
    log ""
    log "To make this automatic in future deploys, grant the CI runner user"
    log "passwordless sudo on the following commands (see CLIENT_VPS_SETUP_GUIDE §22):"
    log "  /usr/bin/rm -rf /var/lib/docker/containers/*"
    log "  /usr/bin/systemctl restart docker     (optional, only if you want auto-recovery)"
    fail "Deploy aborted: Dead-container tombstones detected and could not be fully cleaned automatically."
  fi
  log "Sweep complete — tombstones cleared."
else
  log "No stale containers found for this project — clean state."
fi

# ---------------------------------------------------------------------------
# 1.5 Pre-build disk reclaim — CRITICAL on small/shared multi-client hosts.
#
# The post-build prune (step 7) only runs AFTER a successful build. If the disk
# is already near-full the build itself dies ("no space left on device" while
# extracting a layer) and the cleanup that follows never runs — a deadlock that
# wedges every subsequent deploy. So reclaim space BEFORE building: always drop
# stopped containers + dangling images + cap the BuildKit cache; and if free
# space on the Docker root is under PREBUILD_MIN_FREE_GB, hard-purge all unused
# images + the entire build cache. Also trim the GitHub Actions runner _diag
# logs, which grow unbounded on the same volume (the failure trace showed
# _diag/Worker_*.log filling the disk). None of this touches running containers,
# their in-use images, or named volumes (Redis/Postgres data stay intact).
# ---------------------------------------------------------------------------
PREBUILD_MIN_FREE_GB="${PREBUILD_MIN_FREE_GB:-8}"
PREBUILD_HARD_FLOOR_GB="${PREBUILD_HARD_FLOOR_GB:-3}"
# NOTE: use `docker builder prune`, NOT `docker buildx prune`. `docker compose build` fills the
# dockerd-integrated BuildKit cache, which `docker builder prune` / `docker system prune` manage;
# `docker buildx prune` can target a different builder's cache and silently leave the real one
# uncapped (observed: 18 GB of build cache accumulated despite a buildx-prune step).
log "Pre-build cleanup: stopped containers + dangling images + BuildKit cache..."
docker container prune -f >/dev/null 2>&1 || true
docker image prune -f >/dev/null 2>&1 || true
docker builder prune --force --keep-storage 3GB >/dev/null 2>&1 || true

if [ -d "$HOME/actions-runner/_diag" ]; then
  find "$HOME/actions-runner/_diag" -type f -name '*.log' -mtime +2 -delete 2>/dev/null || true
fi

docker_root="$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)"
free_of_root() { df -Pk "$docker_root" 2>/dev/null | awk 'NR==2{printf "%d", $4/1024/1024}'; }
free_gb="$(free_of_root)"
if [ "${free_gb:-0}" -lt "$PREBUILD_MIN_FREE_GB" ]; then
  log "WARNING: only ${free_gb:-0}GB free on ${docker_root} (< ${PREBUILD_MIN_FREE_GB}GB). Hard-purging unused images + full BuildKit cache."
  docker image prune --all --force >/dev/null 2>&1 || true
  docker builder prune --all --force >/dev/null 2>&1 || true
  free_gb="$(free_of_root)"
  log "Post-purge free space on ${docker_root}: ${free_gb:-0}GB"
fi

# Fail LOUDLY (not with a cryptic mid-build "no space left on device") if we still can't free enough.
if [ "${free_gb:-0}" -lt "$PREBUILD_HARD_FLOOR_GB" ]; then
  log "ERROR: only ${free_gb:-0}GB free on ${docker_root} after cleanup (hard floor ${PREBUILD_HARD_FLOOR_GB}GB). Aborting before build to avoid a half-written image. Free disk on the host (docker system prune -af; clear ~/actions-runner*/_diag/*.log; check 'du -xhd1 / | sort -rh') and re-run."
  exit 1
fi

# ---------------------------------------------------------------------------
# 2. Build new Docker image (old containers remain live during build)
# ---------------------------------------------------------------------------
log "Building Docker image..."
# Build the two buildable services ONE AT A TIME instead of the default parallel
# build. The backend and workers images each run a memory-heavy `tsc`/esbuild compile
# in their builder stage; building both at once reliably OOM-kills the compile on a
# small/shared VPS (observed: build runs ~2-3 min then dies with exit 255). Serial
# builds roughly halve peak memory; shared base layers stay cached so the second
# build is fast. Only backend+workers have a `build:` (postgres is host/profiled,
# redis is image-only) — list them explicitly so an image-only service can't abort
# the deploy under `set -e`. Add any new buildable service here.
for build_svc in backend workers; do
  log "Building image: $build_svc"
  docker compose -p "$COMPOSE_PROJECT" "${COMPOSE_FILES[@]}" build "$build_svc"
done

# ---------------------------------------------------------------------------
# 3. Run database migrations (before container swap)
#    Migrations must be backward-compatible so the running container stays healthy
#    during the migration window.
# ---------------------------------------------------------------------------
log "Running Prisma migrations..."
MIGRATE_DATABASE_URL="$(grep -E '^DATABASE_URL=' .env | cut -d= -f2- | sed 's/host\.docker\.internal/127.0.0.1/')"
log "Prisma migrate on host Postgres (127.0.0.1)..."
DATABASE_URL="$MIGRATE_DATABASE_URL" run_host_prisma migrate deploy --schema prisma/schema.prisma

# Prisma client is generated during `docker compose build` (Dockerfile builder stage).
# Do not run `prisma generate` in the production container: npm/npx are removed and
# node_modules/.prisma is root-owned, so generate fails with EACCES as USER app.

# ---------------------------------------------------------------------------
# 3.5 Nginx config drift detection + auto-reload (opt-in)
#
# Why: changes to `nginx/client.conf.template` in the repo do NOT automatically
# apply on the VPS — the active vhost file in `/etc/nginx/sites-available/*.conf`
# only updates when an operator manually `cp`s it and reloads nginx. This is
# how the May 2026 maintenance-gate `auth_request` directive missed the live
# nginx config and silently bypassed the storefront gate. To prevent that,
# this step diffs the repo template against the live nginx file and, when
# `NGINX_AUTO_RELOAD=1` is set in the env, syncs + reloads automatically.
#
# Behaviour:
#   - Default (NGINX_AUTO_RELOAD unset): logs a warning if the file differs
#     so the operator sees drift in the deploy log and can sync manually.
#   - NGINX_AUTO_RELOAD=1: copies template → live, runs `nginx -t`, and
#     `systemctl reload nginx` only if the test passes. Failure aborts the
#     deploy so a broken config never reaches production.
#
# The CI runner needs passwordless `sudo nginx` + `sudo systemctl reload
# nginx` + `sudo cp` permissions for this to work (see CLIENT_VPS_SETUP_GUIDE
# §22). If those aren't granted, leave NGINX_AUTO_RELOAD unset and reload
# manually after each deploy that touches nginx config.
# ---------------------------------------------------------------------------
NGINX_TEMPLATE="$CLIENT_PATH/nginx/client.conf.template"
NGINX_DOMAIN="$(grep -E '^STOREFRONT_URL=' .env | head -1 | cut -d= -f2- | sed -E 's,^https?://,,' | sed -E 's,/.*$,,' | tr -d '[:space:]')"
NGINX_MAINTENANCE_SRC="$CLIENT_PATH/nginx/maintenance.html"
NGINX_MAINTENANCE_DST="/etc/nginx/maintenance/maintenance.html"

# Resolve the live nginx vhost config file that actually serves this domain.
# Historical VPS setups used both naming styles:
#   - /etc/nginx/sites-available/<client-id>.conf
#   - /etc/nginx/sites-available/<domain>.conf
# If we sync the rendered template to the wrong filename, nginx keeps serving
# the stale active file and maintenance-mode fixes never go live (exactly the
# "still seeing bare nginx 503 page" failure mode).
# Vhost path resolution lives in scripts/lib/ so it can be unit-tested against real
# directory fixtures — it silently mis-resolved for months (see that file's header).
# shellcheck source=lib/resolve-nginx-live-conf.sh
if [ -f "$SCRIPT_DIR/lib/resolve-nginx-live-conf.sh" ]; then
  . "$SCRIPT_DIR/lib/resolve-nginx-live-conf.sh"
else
  fail "Missing $SCRIPT_DIR/lib/resolve-nginx-live-conf.sh (required for nginx vhost resolution)"
fi
NGINX_LIVE="$(resolve_nginx_live_conf "$NGINX_DOMAIN" "$COMPOSE_PROJECT")"
NGINX_LIVE_BASENAME="$(basename "$NGINX_LIVE")"
log "Resolved nginx live config target: $NGINX_LIVE (domain=$NGINX_DOMAIN, project=$COMPOSE_PROJECT)"

# The nginx template uses ${CLIENT_DOMAIN}, ${STOREFRONT_PORT}, and ${BACKEND_PORT}
# placeholders so it can be reused across clients. Resolve those here so
# `envsubst` in §3.5b can render a deployable file (without these the live
# nginx config would have literal `${CLIENT_DOMAIN}` strings and fail nginx -t).
#
# CLIENT_DOMAIN  — derived from STOREFRONT_URL in .env (already in NGINX_DOMAIN above).
# STOREFRONT_PORT — required in .env; PM2 starts Next.js on this port.
# BACKEND_PORT    — defaults to 3001 because the docker-compose mapping
#                   `0.0.0.0:3001->3000/tcp` is stable across clients.
NGINX_CLIENT_DOMAIN="$NGINX_DOMAIN"
NGINX_STOREFRONT_PORT="$(grep -E '^STOREFRONT_PORT=' .env | head -1 | cut -d= -f2- | tr -d '[:space:]')"
NGINX_BACKEND_PORT="$(grep -E '^BACKEND_PORT=' .env | head -1 | cut -d= -f2- | tr -d '[:space:]')"
NGINX_BACKEND_PORT="${NGINX_BACKEND_PORT:-3001}"

# 3.5a Install / refresh the static maintenance.html the nginx config references.
#
# The nginx template has `error_page 502 503 /maintenance.html;` mapped to
# `location = /maintenance.html { root /etc/nginx/maintenance; internal; }`,
# so the live nginx process expects a file at /etc/nginx/maintenance/maintenance.html.
# When that file is missing, ANY backend 5xx — including the auth_request gate
# returning timeout — collapses to "nginx tries to serve missing maintenance.html
# → falls back to its built-in 500 page". That's an incident-grade bug because
# routine backend slowness now looks like a fatal site outage instead of a
# friendly maintenance page.
#
# This step installs the maintenance page on every deploy. Idempotent: cp only
# rewrites the file when content differs (cmp -s check), so a no-op deploy
# touches nothing. Requires the same sudoers grants as the nginx auto-reload
# below (see CLIENT_VPS_SETUP_GUIDE §22 "Optional: passwordless sudo grants").
#
# DEPLOY_MAINTENANCE_PAGE_STATUS is captured here and re-emitted in the
# deploy summary at the end of this script so a missed warning earlier in
# the log cannot hide a broken maintenance page experience. As of the
# 2026-05-26 hardening, the nginx template also includes an inline fallback
# (@maintenance_inline) so users never see the bare nginx default 503 page,
# but the static file is still the preferred (full styled) experience.
DEPLOY_MAINTENANCE_PAGE_STATUS="unknown"
if [ -f "$NGINX_MAINTENANCE_SRC" ]; then
  if [ ! -f "$NGINX_MAINTENANCE_DST" ] || ! cmp -s "$NGINX_MAINTENANCE_SRC" "$NGINX_MAINTENANCE_DST"; then
    log "Installing maintenance page to $NGINX_MAINTENANCE_DST"
    sudo mkdir -p "$(dirname "$NGINX_MAINTENANCE_DST")" 2>/dev/null || true
    if sudo -n cp "$NGINX_MAINTENANCE_SRC" "$NGINX_MAINTENANCE_DST" 2>/dev/null; then
      sudo -n chmod 644 "$NGINX_MAINTENANCE_DST" 2>/dev/null || true
      log "Maintenance page installed."
      DEPLOY_MAINTENANCE_PAGE_STATUS="installed"
    else
      log "WARNING: could not install maintenance page (no passwordless sudo for cp)."
      log "Without it, the storefront falls back to nginx's inline maintenance page"
      log "(branded but minimal). For the FULL styled experience, run on the VPS once:"
      log "  sudo bash $CLIENT_PATH/scripts/install-maintenance-page.sh"
      log "Or directly:"
      log "  sudo mkdir -p $(dirname "$NGINX_MAINTENANCE_DST")"
      log "  sudo cp $NGINX_MAINTENANCE_SRC $NGINX_MAINTENANCE_DST"
      DEPLOY_MAINTENANCE_PAGE_STATUS="missing_no_sudo"
    fi
  else
    log "Maintenance page already in sync — no change."
    DEPLOY_MAINTENANCE_PAGE_STATUS="in_sync"
  fi
else
  log "WARNING: $NGINX_MAINTENANCE_SRC not found in repo. The nginx template references"
  log "/maintenance.html via error_page — without the source file the inline fallback"
  log "in client.conf.template still serves a minimal branded page (no bare nginx default)."
  DEPLOY_MAINTENANCE_PAGE_STATUS="source_missing"
fi

if [ -f "$NGINX_TEMPLATE" ]; then
  # Validate that all placeholder variables are present before rendering. Missing
  # any of these would yield a config with literal ${VAR} strings → nginx -t
  # would fail with "cannot load certificate /etc/letsencrypt/live/${CLIENT_DOMAIN}/..."
  # which is exactly the production incident (May 2026) that motivated parameterising
  # this template.
  if [ -z "$NGINX_CLIENT_DOMAIN" ] || [ -z "$NGINX_STOREFRONT_PORT" ]; then
    log "WARNING: cannot render nginx template — missing required env vars:"
    log "  CLIENT_DOMAIN (derived from STOREFRONT_URL): '${NGINX_CLIENT_DOMAIN}'"
    log "  STOREFRONT_PORT: '${NGINX_STOREFRONT_PORT}'"
    log "  BACKEND_PORT (defaults to 3001): '${NGINX_BACKEND_PORT}'"
    log "Set these in $CLIENT_PATH/.env and re-run, or sync nginx manually."
  else
    # Render the template into a tmpfile with envsubst, then diff against live.
    NGINX_RENDERED="$(mktemp --suffix=.nginx.conf)"
    # shellcheck disable=SC2016
    CLIENT_DOMAIN="$NGINX_CLIENT_DOMAIN" \
      STOREFRONT_PORT="$NGINX_STOREFRONT_PORT" \
      BACKEND_PORT="$NGINX_BACKEND_PORT" \
      envsubst '${CLIENT_DOMAIN} ${STOREFRONT_PORT} ${BACKEND_PORT}' \
      < "$NGINX_TEMPLATE" > "$NGINX_RENDERED"

    # Sanity check: rendered file must not contain any unsubstituted ${...}
    # placeholders. If it does, the env var lookup failed silently.
    if grep -qE '\$\{[A-Z_]+\}' "$NGINX_RENDERED"; then
      log "ERROR: rendered nginx config still contains unsubstituted placeholders:"
      grep -nE '\$\{[A-Z_]+\}' "$NGINX_RENDERED" | head -5 | while IFS= read -r line; do log "  $line"; done
      rm -f "$NGINX_RENDERED"
      fail "Nginx template rendering produced an invalid config. Fix .env variables and re-run."
    fi

    if [ ! -f "$NGINX_LIVE" ]; then
      log "Nginx live config $NGINX_LIVE does not exist yet (first deploy?)."
      if [ "${NGINX_AUTO_RELOAD:-0}" = "1" ] && sudo -n true 2>/dev/null; then
        log "NGINX_AUTO_RELOAD=1 — installing initial rendered config"
        sudo -n cp "$NGINX_RENDERED" "$NGINX_LIVE"
        # Ensure the new config is enabled when we created a new
        # /sites-available file on first deploy.
        if [[ "$NGINX_LIVE" == /etc/nginx/sites-available/* ]]; then
          sudo -n ln -sfn "$NGINX_LIVE" "/etc/nginx/sites-enabled/$NGINX_LIVE_BASENAME"
        fi
        if sudo -n nginx -t >/dev/null 2>&1; then
          sudo -n systemctl reload nginx && log "Nginx reload succeeded."
        else
          # No previous config to restore on a first install — remove the broken file
          # so nginx cannot pick it up on an unrelated reload later.
          sudo -n rm -f "/etc/nginx/sites-enabled/$NGINX_LIVE_BASENAME" 2>/dev/null || true
          sudo -n nginx -t || true
          rm -f "$NGINX_RENDERED"
          fail "Nginx config test failed after installing rendered template (site left disabled)."
        fi
      else
        log "Leaving rendered file at $NGINX_RENDERED for manual install:"
        log "  sudo cp $NGINX_RENDERED $NGINX_LIVE && sudo nginx -t && sudo systemctl reload nginx"
      fi
    elif ! cmp -s "$NGINX_RENDERED" "$NGINX_LIVE"; then
      log "Nginx config drift detected: rendered template differs from $NGINX_LIVE"
      if [ "${NGINX_AUTO_RELOAD:-0}" = "1" ]; then
        # Non-interactive sudo only. A runner without the passwordless grants must
        # degrade to the warning path — never hang on a password prompt and never
        # fail an otherwise-healthy deploy just because the edge cannot be synced.
        if ! sudo -n true 2>/dev/null; then
          log "WARNING: NGINX_AUTO_RELOAD=1 but this runner has no passwordless sudo."
          log "Live nginx config is STALE. Sync manually on this VPS:"
          log "  sudo cp $NGINX_RENDERED $NGINX_LIVE && sudo nginx -t && sudo systemctl reload nginx"
          log "Grant sudo for cp/nginx/systemctl (CLIENT_VPS_SETUP_GUIDE §22) to automate this."
        else
          log "NGINX_AUTO_RELOAD=1 — syncing rendered template to live and reloading nginx"
          # Always keep a restorable copy: the rollback below depends on it.
          # Kept outside /etc/nginx: nginx loads every file in sites-enabled, backups included.
          NGINX_BACKUP="/var/backups/$(basename "$NGINX_LIVE").nginx-$(date +%Y%m%d-%H%M%S)"
          if ls /etc/nginx/sites-enabled/*.bak-* >/dev/null 2>&1; then
            log "WARNING: old config backups are in /etc/nginx/sites-enabled and nginx loads them. Remove the *.bak-* files there."
          fi
          sudo -n cp "$NGINX_LIVE" "$NGINX_BACKUP" && log "Backed up live config to $NGINX_BACKUP"
          sudo -n cp "$NGINX_RENDERED" "$NGINX_LIVE"
          if sudo -n nginx -t >/dev/null 2>&1; then
            sudo -n systemctl reload nginx
            log "Nginx reload succeeded."
          else
            # Restore FIRST — a broken vhost left in place would take the site down on
            # the next unrelated nginx reload, long after this deploy log is forgotten.
            log "Nginx config test FAILED after sync — restoring previous config"
            sudo -n cp "$NGINX_BACKUP" "$NGINX_LIVE" && log "Restored $NGINX_LIVE from $NGINX_BACKUP"
            sudo -n nginx -t || true
            rm -f "$NGINX_RENDERED"
            fail "Nginx config test failed; live config restored from backup and nginx NOT reloaded. Fix nginx/client.conf.template before the next deploy."
          fi
        fi
      else
        log "WARNING: live nginx config is stale. Run on this VPS to sync:"
        log "  sudo cp $NGINX_RENDERED $NGINX_LIVE && sudo nginx -t && sudo systemctl reload nginx"
        log "Or set NGINX_AUTO_RELOAD=1 in $CLIENT_PATH/.env to automate this."
      fi
    else
      log "Nginx config in sync with rendered template — no reload required."
      rm -f "$NGINX_RENDERED"
    fi
  fi
fi

# ---------------------------------------------------------------------------
# 4. Swap containers (minimal-downtime restart)
#    Nginx maintenance page handles the ~3–5s window automatically.
#
# We DELIBERATELY do NOT use `docker compose up --force-recreate`. Compose
# v2's force-recreate uses a "rename-then-create" pattern (renames the old
# container to `<old-id>_<service>` as a backup, then creates a new
# container with the canonical name). When the old container is a ghost
# tombstone the §1.75 sweep couldn't fully clear, the rename appears to
# succeed but Compose's bookkeeping still has the original ID queued for a
# final "start" call — that call then fails with "No such container: <id>"
# and the whole deploy exits 1 even though the new canonical containers
# came up correctly. We've seen this kill three deploys in a row.
#
# The safer protocol is explicit:
#   (a) docker compose stop <services>     — gracefully shut down by name
#   (b) docker rm -f <canonical-names>     — remove by name (NOT by ID), so
#                                            stale ID references can't lead
#                                            us back into the rename path
#   (c) docker compose up -d <services>    — fresh create. Compose has
#                                            nothing renamed to track, so
#                                            no phantom "start" trailer.
#
# --remove-orphans on the `up` still strips any container labeled with this
# project but no longer defined in the active compose files (e.g. the old
# `postgres` service from before host-Postgres migration; jaeger from the
# OTEL overlay if it ever ran).
# ---------------------------------------------------------------------------
log "Stopping existing service containers (graceful)..."
docker compose -p "$COMPOSE_PROJECT" "${COMPOSE_FILES[@]}" stop backend workers redis 2>&1 | sed 's/^/  /' || true

log "Removing existing service containers by name..."
# `docker rm -f` is a no-op (with stderr noise) when the container doesn't
# exist, which is exactly what we want — we just need the canonical names
# to be free before `up` creates fresh ones. Names are formed from CLIENT_ID
# per the docker-compose.yml container_name template.
for cname in "${COMPOSE_PROJECT}-backend" "${COMPOSE_PROJECT}-workers" "${COMPOSE_PROJECT}-redis"; do
  if docker container inspect "$cname" >/dev/null 2>&1; then
    log "  Removing $cname"
    docker rm -f "$cname" >/dev/null 2>&1 || true
  fi
done

log "Bringing up fresh containers..."
# Shown as `version` by /health. package.json is not used: client repos keep their own version there.
BACKEND_CORE_VERSION="$(sed -n 's/^backend-core:[[:space:]]*//p' "$GIT_ROOT/PLATFORM_VERSION" 2>/dev/null | head -1 | tr -d '[:space:]' || true)"
export BACKEND_CORE_VERSION
docker compose -p "$COMPOSE_PROJECT" "${COMPOSE_FILES[@]}" up -d --remove-orphans redis
docker compose -p "$COMPOSE_PROJECT" "${COMPOSE_FILES[@]}" up -d --remove-orphans backend workers

# ---------------------------------------------------------------------------
# 5. Health check — retry until backend is responding or timeout
# ---------------------------------------------------------------------------
BACKEND_PORT=$(grep -E '^BACKEND_PORT=' .env | cut -d= -f2 | tr -d '[:space:]')
BACKEND_PORT="${BACKEND_PORT:-3001}"
HEALTH_URL="http://127.0.0.1:${BACKEND_PORT}/api/v1/health"
READY_URL="http://127.0.0.1:${BACKEND_PORT}/api/v1/health/ready"

log "Waiting for backend health at $HEALTH_URL..."
for i in $(seq 1 $HEALTH_RETRIES); do
  if curl -fsS "$HEALTH_URL" >/dev/null 2>&1; then
    log "Health check passed (attempt $i/${HEALTH_RETRIES})"
    break
  fi
  if [ "$i" -eq "$HEALTH_RETRIES" ]; then
    log "Health check failed after ${HEALTH_RETRIES} attempts — dumping container logs"
    docker compose -p "$COMPOSE_PROJECT" "${COMPOSE_FILES[@]}" logs --tail=50 backend || true
    docker compose -p "$COMPOSE_PROJECT" "${COMPOSE_FILES[@]}" logs --tail=50 workers || true
    fail "Backend did not become healthy after deploy. Manual intervention required."
  fi
  sleep "$HEALTH_INTERVAL"
done

# ---------------------------------------------------------------------------
# 5.5 Runtime readiness check (informational — do not block deploy)
#     Ops config is filled incrementally; /health/ready may stay not_ready until
#     all keys are saved. CD must still ship code fixes (e.g. partial config save).
# ---------------------------------------------------------------------------
log "Checking readiness payload at $READY_URL (non-blocking)..."
READY_RESPONSE="$(curl -sS "$READY_URL" || true)"
if ! echo "$READY_RESPONSE" | grep -q '"status":"ready"'; then
  log "WARNING: Readiness status is not 'ready' yet. Response: $READY_RESPONSE"
  log "WARNING: Finish Ops config and restart API/workers when convenient."
elif ! echo "$READY_RESPONSE" | grep -q '"runtimeConfigMissingKeys":\[\]'; then
  log "WARNING: runtimeConfigMissingKeys is not empty. Response: $READY_RESPONSE"
  log "WARNING: CD succeeded; complete missing keys via Ops UI before go-live."
else
  log "Readiness check passed (status=ready, no missing runtime keys)."
fi

# ---------------------------------------------------------------------------
# 6. Verify workers are up
# ---------------------------------------------------------------------------
WORKERS_STATUS=$(docker compose -p "$COMPOSE_PROJECT" "${COMPOSE_FILES[@]}" ps workers --format json 2>/dev/null | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('State','unknown'))" 2>/dev/null || echo "unknown")
if [ "$WORKERS_STATUS" != "running" ]; then
  log "WARNING: workers container may not be in running state (status: $WORKERS_STATUS)"
  log "Check: docker compose logs workers"
fi

# ---------------------------------------------------------------------------
# 7. Clean up dangling images and trim BuildKit cache from this deploy
#
# Why both:
#   - `docker image prune -f` removes untagged/dangling images from this build.
#   - `docker buildx prune --keep-storage 3GB` caps the BuildKit cache so
#     long-lived multi-client VPS hosts don't accumulate tens of GB of
#     intermediate build layers (observed: 20 GB cache after ~35 builds in
#     40h). The 3GB ceiling preserves enough recent layers to keep the next
#     build fast, while evicting older layers automatically.
#
# Safety: neither command touches running containers, in-use images, named
# volumes (e.g. Redis data), or any container filesystem. Only build-time
# scratch data is removed.
# ---------------------------------------------------------------------------
log "Pruning dangling images..."
docker image prune -f >/dev/null 2>&1 || true

log "Trimming BuildKit cache (keep last 3GB of reusable layers)..."
# `docker builder prune` (dockerd BuildKit cache used by `docker compose build`), NOT
# `docker buildx prune` — the latter can miss the real cache and let it grow unbounded.
docker builder prune --force --keep-storage 3GB >/dev/null 2>&1 || true

# ---------------------------------------------------------------------------
# Deploy summary — re-emit any non-fatal warnings here so they cannot get
# buried in earlier log lines. Operators reading the bottom of CI output
# should see at a glance whether anything needs manual follow-up.
# ---------------------------------------------------------------------------
case "${DEPLOY_MAINTENANCE_PAGE_STATUS:-unknown}" in
  installed|in_sync)
    log "Maintenance page status: ${DEPLOY_MAINTENANCE_PAGE_STATUS} (full branded page will be served on 503)."
    ;;
  missing_no_sudo)
    log "════════════════════════════════════════════════════════════════════"
    log "  POST-DEPLOY ACTION REQUIRED — maintenance page is NOT installed."
    log ""
    log "  Symptom: the storefront returns a MINIMAL inline page during"
    log "  maintenance (acceptable but not the full styled experience)."
    log ""
    log "  Fix (run once on the VPS as a user with sudo):"
    log "    sudo bash $CLIENT_PATH/scripts/install-maintenance-page.sh"
    log ""
    log "  To make this self-heal on future deploys, add the sudoers grants"
    log "  from CLIENT_VPS_SETUP_GUIDE §22 'Maintenance page install' to"
    log "  /etc/sudoers.d/<runner-user>."
    log "════════════════════════════════════════════════════════════════════"
    ;;
  source_missing)
    log "════════════════════════════════════════════════════════════════════"
    log "  WARNING — nginx/maintenance.html missing from repo."
    log "  The nginx config's inline fallback (@maintenance_inline) will"
    log "  serve a minimal branded page, but the full styled page is gone."
    log "  Restore nginx/maintenance.html from git history if this was"
    log "  accidental."
    log "════════════════════════════════════════════════════════════════════"
    ;;
esac

log "Deploy complete. SHA=$CURRENT_SHA Port=$BACKEND_PORT"
