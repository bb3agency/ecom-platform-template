#!/usr/bin/env bash
# =============================================================================
# vps-frontend-deploy.sh - VPS-side deploy script for Next.js frontend
#
# Executed locally by the self-hosted GitHub Actions runner installed on this VPS.
# The runner pulls the job from GitHub via outbound HTTPS and runs this script
# directly - no inbound SSH connection is opened.
#
# Every deploy (default):
#   1. git fetch + reset to origin/main at monorepo root
#   2. npm ci + npm run build in a separate folder next to FRONTEND_PATH
#      (<FRONTEND_PATH>.build). The running shop keeps its .next and node_modules.
#   3. swap in the finished .next and node_modules, then pm2 reload
#   4. HTTP health check. If it fails, the previous build is put back and reloaded.
#
# The shop is away only while PM2 restarts it (a few seconds). A failed install or
# build does not touch the shop. During a deploy the disk holds a second
# node_modules and .next (about 1.1 GB); both extra copies are removed at the end.
#
# git pull alone does NOT update what browsers see — this script (or phase10
# wrapping it) must run after code changes.
#
# Optional: SKIP_FRONTEND_BUILD=true — PM2 reload + health check only (backend-only
# pushes). Never use after frontend code changed; .last-frontend-build-sha is not updated.
#
# Usage:
#   bash scripts/vps-frontend-deploy.sh <FRONTEND_PATH> <COMMIT_SHA>
#
# Arguments:
#   FRONTEND_PATH  Absolute path to the client frontend directory on VPS
#   COMMIT_SHA     The git commit SHA that CI validated (for verification)
# =============================================================================

set -euo pipefail

resolve_storefront_port() {
  local base_path="$1"
  local env_file=""
  local port=""
  for env_file in .env.local .env.production.local .env.production; do
    if [ -f "$base_path/$env_file" ]; then
      port=$(grep -E '^STOREFRONT_PORT=' "$base_path/$env_file" | head -1 | cut -d= -f2- | tr -d '"' | xargs || true)
      if [ -n "$port" ]; then
        echo "$port"
        return 0
      fi
    fi
  done
  echo "3101"
}

FRONTEND_PATH="${1:-}"
COMMIT_SHA="${2:-}"

if [ -z "$FRONTEND_PATH" ] || [ -z "$COMMIT_SHA" ]; then
  echo "::error::Usage: vps-frontend-deploy.sh <FRONTEND_PATH> <COMMIT_SHA>"
  exit 1
fi

if [ ! -d "$FRONTEND_PATH" ]; then
  echo "::error::FRONTEND_PATH does not exist: $FRONTEND_PATH"
  exit 1
fi

if [ ! -f "$FRONTEND_PATH/package.json" ]; then
  echo "::error::No package.json found at $FRONTEND_PATH - is this a Next.js project?"
  exit 1
fi

DEPLOY_SHA_RECORD="$FRONTEND_PATH/.last-frontend-deploy-sha"
BUILD_SHA_RECORD="$FRONTEND_PATH/.last-frontend-build-sha"
SKIP_BUILD="${SKIP_FRONTEND_BUILD:-false}"
# Beside FRONTEND_PATH, so moving the finished folders is a rename on the same disk.
BUILD_DIR="${FRONTEND_PATH%/}.build"
LIVE_NEXT="$FRONTEND_PATH/.next"
LIVE_MODULES="$FRONTEND_PATH/node_modules"

CLIENT_ID=""
for env_file in .env.local .env.production.local .env.production; do
  if [ -f "$FRONTEND_PATH/$env_file" ]; then
    CLIENT_ID=$(grep -E '^CLIENT_ID=' "$FRONTEND_PATH/$env_file" | head -1 | cut -d= -f2- | tr -d '"' | tr -d "'" | xargs || true)
    if [ -n "$CLIENT_ID" ]; then
      break
    fi
  fi
done

if [ -z "$CLIENT_ID" ]; then
  CLIENT_ID=$(basename "$(dirname "$FRONTEND_PATH")")
  echo "::warning::CLIENT_ID not found in env files. Using directory-derived name: $CLIENT_ID"
fi

PM2_NAME="${CLIENT_ID}-frontend"
STOREFRONT_PORT=$(resolve_storefront_port "$FRONTEND_PATH")
echo "PM2 process name: $PM2_NAME"

# When a job ends, the GitHub runner kills every process that carries the job's
# RUNNER_TRACKING_ID. PM2 passes its caller's environment on to the shop, and to its own
# daemon when it starts one, so without this the runner kills the shop it just deployed.
pm2() {
  env -u RUNNER_TRACKING_ID pm2 "$@"
}

PM2_KNOWN=false
if pm2 describe "$PM2_NAME" >/dev/null 2>&1; then PM2_KNOWN=true; fi

reload_storefront() {
  cd "$FRONTEND_PATH" || return 1
  if [ "$PM2_KNOWN" = "true" ]; then
    pm2 reload "$PM2_NAME" --update-env || return 1
    echo "PM2 reload issued for $PM2_NAME"
  else
    echo "::warning::PM2 process '$PM2_NAME' not found. Starting it on port $STOREFRONT_PORT."
    echo "Run 'pm2 startup' once on this server so it also starts after a reboot."
    pm2 start npm --name "$PM2_NAME" -- start -- -p "$STOREFRONT_PORT" || return 1
    PM2_KNOWN=true
    pm2 save || return 1
  fi
}

# Swaps the previous .next and node_modules back in; what was live goes to BUILD_DIR.
# .next goes last: until it is back, .next.old says that there is still something to put back.
put_previous_build_back() {
  local live=""
  for live in "$LIVE_MODULES" "$LIVE_NEXT"; do
    if [ -e "$live.old" ]; then
      if [ -e "$live" ]; then mv "$live" "$BUILD_DIR/"; fi
      mv "$live.old" "$live"
    fi
  done
}

# .next.old/BUILD_ID exists from the swap until the new build has passed the health check. If it
# is still there, that deploy was stopped in between and nobody knows whether its build works.
repair_interrupted_swap() {
  if [ -f "$LIVE_NEXT.old/BUILD_ID" ]; then
    echo "::warning::A deploy was stopped before its new build had answered. Putting the previous build back."
    rm -rf "$BUILD_DIR"
    mkdir "$BUILD_DIR"
    put_previous_build_back
    reload_storefront || echo "::warning::PM2 could not reload $PM2_NAME after the previous build was put back."
  fi
}

clean_up() {
  repair_interrupted_swap
  rm -rf "$BUILD_DIR"
}

GIT_ROOT=$(git -C "$FRONTEND_PATH" rev-parse --show-toplevel 2>/dev/null || echo "$FRONTEND_PATH")

echo "===== Frontend deploy started ====="
echo "Path:   $FRONTEND_PATH"
echo "Git:    $GIT_ROOT"
echo "SHA:    $COMMIT_SHA"
echo "Time:   $(date -u '+%Y-%m-%dT%H:%M:%SZ')"

# Leftovers of an earlier deploy that was interrupted.
trap clean_up EXIT
clean_up
rm -rf "$LIVE_NEXT.old" "$LIVE_MODULES.old"

# ---------------------------------------------------------------------------
# 1. Sync git at monorepo root (git pull is not enough without build + pm2)
# ---------------------------------------------------------------------------
echo ""
echo "----- Step 1: git sync -----"
cd "$GIT_ROOT"
git fetch --quiet origin main
git checkout main 2>/dev/null || git checkout -B main origin/main
git reset --hard "origin/main"

ACTUAL_SHA=$(git rev-parse HEAD)
if [ "$ACTUAL_SHA" != "$COMMIT_SHA" ]; then
  echo "::error::SHA mismatch - expected $COMMIT_SHA, got $ACTUAL_SHA"
  echo "Another push may have landed mid-deploy. Failing safely."
  exit 1
fi
echo "SHA verified: $ACTUAL_SHA"

# ---------------------------------------------------------------------------
# 2. Install dependencies and production build (default: always)
# ---------------------------------------------------------------------------
echo ""
echo "----- Step 2: frontend build -----"
if [ "$SKIP_BUILD" = "true" ]; then
  echo "::warning::SKIP_FRONTEND_BUILD=true — skipping npm ci / npm run build."
  echo "Use only for backend-only deploys. Browsers will keep the previous .next bundle."
  if [ -f "$BUILD_SHA_RECORD" ]; then
    echo "Last built SHA: $(cat "$BUILD_SHA_RECORD")"
  else
    echo "::warning::No $BUILD_SHA_RECORD — frontend may never have been built on this host."
  fi
else
  mkdir "$BUILD_DIR"
  git -C "$FRONTEND_PATH" archive --format=tar HEAD . | tar -C "$BUILD_DIR" -xf -
  # The env files are not in git; the build needs the same ones as the running shop.
  for env_file in "$FRONTEND_PATH"/.env*; do
    if [ -f "$env_file" ]; then cp -p "$env_file" "$BUILD_DIR/"; fi
  done

  echo "Running npm ci in $BUILD_DIR…"
  if ! (cd "$BUILD_DIR" && npm ci --prefer-offline --no-audit 2>&1); then
    echo "::error::npm ci failed. The running shop was not touched."
    exit 1
  fi

  echo "Running npm run build in $BUILD_DIR…"
  if ! (cd "$BUILD_DIR" && npm run build 2>&1); then
    echo "::error::npm run build failed. The running shop was not touched."
    exit 1
  fi

  if [ ! -f "$BUILD_DIR/.next/BUILD_ID" ] || [ ! -d "$BUILD_DIR/node_modules" ]; then
    echo "::error::The build finished but is incomplete. The running shop was not touched."
    exit 1
  fi
  # Every deploy builds in a new folder, so this cache (about 190 MB) is never read again.
  rm -rf "$BUILD_DIR/.next/cache"
  echo "Build complete and verified."
fi

cd "$FRONTEND_PATH"

# ---------------------------------------------------------------------------
# 3. Swap in the new build and reload PM2
# ---------------------------------------------------------------------------
echo ""
echo "----- Step 3: swap and PM2 reload -----"

wait_until_healthy() {
  local url="http://127.0.0.1:${STOREFRONT_PORT}/"
  local max_retries=20
  local retry_delay=3
  local http_code=""
  local i=0
  for i in $(seq 1 "$max_retries"); do
    http_code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 5 "$url" 2>/dev/null || true)
    if [[ "$http_code" =~ ^(200|301|302|307|308)$ ]]; then
      echo "Health check passed (HTTP $http_code) after $i attempt(s)."
      return 0
    fi
    if [ "$i" -lt "$max_retries" ]; then
      echo "  Attempt $i/$max_retries - HTTP $http_code. Retrying in ${retry_delay}s..."
      sleep "$retry_delay"
    fi
  done
  echo "::error::Frontend health check failed after $max_retries attempts (last HTTP $http_code)."
  return 1
}

if [ "$SKIP_BUILD" != "true" ]; then
  # An untracked next.config.js would win over next.config.ts from git.
  rm -f "$FRONTEND_PATH/next.config.js"
  # Four renames. If one fails or the script is stopped here, clean_up puts the old pair back.
  if [ -e "$LIVE_NEXT" ]; then mv "$LIVE_NEXT" "$LIVE_NEXT.old"; fi
  if [ -e "$LIVE_MODULES" ]; then mv "$LIVE_MODULES" "$LIVE_MODULES.old"; fi
  mv "$BUILD_DIR/.next" "$LIVE_NEXT"
  mv "$BUILD_DIR/node_modules" "$LIVE_MODULES"
fi

# ---------------------------------------------------------------------------
# 4. Reload and health check
# ---------------------------------------------------------------------------
if ! { reload_storefront && wait_until_healthy; }; then
  echo "PM2 logs:"
  pm2 logs "$PM2_NAME" --lines 30 --nostream 2>/dev/null || true
  if [ "$SKIP_BUILD" = "true" ]; then
    echo "::error::The storefront does not answer after the reload. Its build was not changed."
  elif [ ! -f "$LIVE_NEXT.old/BUILD_ID" ]; then
    echo "::error::The new build is in place but does not answer. There is no previous build to put back."
  else
    echo "::error::The new build does not answer. Putting the previous build back."
    put_previous_build_back
    if reload_storefront && wait_until_healthy; then
      echo "::warning::The shop runs on the previous build again. $COMMIT_SHA is checked out but not live."
    else
      echo "::error::The previous build is back in place but does not answer either. The shop is down; check the PM2 logs, the env files and the backend."
    fi
  fi
  exit 1
fi

# The new build answers. From here on the old one is not put back any more.
rm -f "$LIVE_NEXT.old/BUILD_ID"
rm -rf "$LIVE_NEXT.old" "$LIVE_MODULES.old"

# ---------------------------------------------------------------------------
# 5. Record what is live (build SHA separately: a skipped build keeps the old one)
# ---------------------------------------------------------------------------
if [ "$SKIP_BUILD" != "true" ]; then
  echo "$COMMIT_SHA" > "$BUILD_SHA_RECORD"
fi
echo "$COMMIT_SHA" > "$DEPLOY_SHA_RECORD"
echo "Deploy SHA recorded: $COMMIT_SHA"

echo ""
echo "===== Frontend deploy complete ====="
echo "Process:    $PM2_NAME"
echo "Deploy SHA: $COMMIT_SHA"
if [ -f "$BUILD_SHA_RECORD" ]; then
  echo "Build SHA:  $(cat "$BUILD_SHA_RECORD")"
fi
echo "Time:       $(date -u '+%Y-%m-%dT%H:%M:%SZ')"
