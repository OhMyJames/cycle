#!/usr/bin/env bash
# Root-owned deployment helper installed on infra-sgp as /usr/local/sbin/deploy-cycle-gateway.
# Invoked by the restricted GitHub Actions runner user (`cycle-deploy`) via sudoers:
#   cycle-deploy ALL=(root) NOPASSWD: /usr/local/sbin/deploy-cycle-gateway
#
# Usage:
#   deploy-cycle-gateway ghcr.io/ohmyjames/cycle-gateway@sha256:<64-hex>
#
# Guarantees:
#   - Accepts only immutable digest-pinned images from ghcr.io/ohmyjames/cycle-gateway.
#   - Creates online SQLite backups for gateway.db and loop/loop.db before restarting (keeps last 14 each).
#   - Verifies /gateway/health on 127.0.0.1:18170 after starting the new image.
#   - Automatically rolls back to the previous image if startup or health check fails.

set -euo pipefail

DEPLOY_DIR="${CYCLE_GATEWAY_DEPLOY_DIR:-/opt/cycle-gateway}"
COMPOSE_FILE="${DEPLOY_DIR}/compose.yaml"
ENV_FILE="${DEPLOY_DIR}/.env"
IMAGE_ENV_FILE="${DEPLOY_DIR}/image.env"
CURRENT_IMAGE_FILE="${DEPLOY_DIR}/current-image"
DATA_DIR="${DEPLOY_DIR}/data"
BACKUP_DIR="${DEPLOY_DIR}/backups"
HEALTH_URL="${CYCLE_GATEWAY_HEALTH_URL:-http://127.0.0.1:18170/gateway/health}"
HEALTH_TIMEOUT_SECONDS="${CYCLE_GATEWAY_HEALTH_TIMEOUT:-30}"
BACKUP_KEEP="${CYCLE_GATEWAY_BACKUP_KEEP:-14}"

IMAGE_REGEX='^ghcr\.io/ohmyjames/cycle-gateway(:[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$'

die() {
  echo "deploy-cycle-gateway: error: $*" >&2
  exit 1
}

log() {
  echo "[deploy-cycle-gateway] $(date -u '+%Y-%m-%dT%H:%M:%SZ') $*"
}

if [[ $# -ne 1 ]]; then
  die "expected exactly 1 argument: <ghcr.io/ohmyjames/cycle-gateway@sha256:...>"
fi

TARGET_IMAGE="$1"
if [[ ! "$TARGET_IMAGE" =~ $IMAGE_REGEX ]]; then
  die "refusing unapproved or unpinned image reference: ${TARGET_IMAGE}"
fi

[[ -f "$COMPOSE_FILE" ]] || die "missing ${COMPOSE_FILE}"
[[ -f "$ENV_FILE" ]] || die "missing ${ENV_FILE}"
[[ -d "$DATA_DIR" ]] || die "missing ${DATA_DIR}"

mkdir -p "$BACKUP_DIR"
chmod 0700 "$BACKUP_DIR"

PREV_IMAGE=""
if [[ -f "$CURRENT_IMAGE_FILE" ]]; then
  PREV_IMAGE="$(tr -d '[:space:]' < "$CURRENT_IMAGE_FILE")"
fi
if [[ -z "$PREV_IMAGE" ]]; then
  PREV_IMAGE="$(docker inspect --format '{{index .RepoDigests 0}}' cycle-gateway 2>/dev/null || true)"
fi
if [[ -n "$PREV_IMAGE" && ! "$PREV_IMAGE" =~ $IMAGE_REGEX ]]; then
  PREV_IMAGE=""
fi

write_image_env() {
  local img="$1"
  local tmp
  tmp="$(mktemp "${DEPLOY_DIR}/.image.env.XXXXXX")"
  chmod 0600 "$tmp"
  printf 'CYCLE_GATEWAY_IMAGE=%s\n' "$img" > "$tmp"
  mv -f "$tmp" "$IMAGE_ENV_FILE"
}

run_compose_up() {
  local img="$1"
  write_image_env "$img"
  docker compose \
    --project-directory "$DEPLOY_DIR" \
    --env-file "$IMAGE_ENV_FILE" \
    -f "$COMPOSE_FILE" \
    up -d --remove-orphans
}

wait_healthy() {
  local deadline=$((SECONDS + HEALTH_TIMEOUT_SECONDS))
  while (( SECONDS < deadline )); do
    local body
    body="$(curl -fsS --max-time 3 "$HEALTH_URL" 2>/dev/null || true)"
    if [[ "$body" == *'"ok":true'* ]]; then
      return 0
    fi
    sleep 1
  done
  return 1
}

backup_one_sqlite() {
  local db="$1"
  local prefix="$2"
  local ts="$3"
  if [[ ! -f "$db" ]]; then
    log "no existing ${prefix}.db (${db}) yet; skipping backup"
    return 0
  fi
  local backup_file="${BACKUP_DIR}/${prefix}-${ts}.db"
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "$db" ".timeout 5000" ".backup '${backup_file}'"
  else
    cp -p "$db" "$backup_file"
  fi
  chmod 0600 "$backup_file"
  log "backed up SQLite database ${db} to ${backup_file}"

  # Prune oldest backups for this prefix beyond BACKUP_KEEP.
  local count=0
  while IFS= read -r old; do
    count=$((count + 1))
    if (( count > BACKUP_KEEP )); then
      rm -f "$old"
    fi
  done < <(ls -1t "${BACKUP_DIR}/${prefix}-"*.db 2>/dev/null || true)
}

backup_sqlite() {
  local ts
  ts="$(date -u '+%Y%m%dT%H%M%SZ')"
  backup_one_sqlite "${DATA_DIR}/gateway.db" "gateway" "$ts"
  backup_one_sqlite "${DATA_DIR}/loop/loop.db" "loop" "$ts"
}

log "target image: ${TARGET_IMAGE}"
if [[ -n "$PREV_IMAGE" ]]; then
  log "previous image: ${PREV_IMAGE}"
fi

log "pulling target image"
docker pull "$TARGET_IMAGE"

backup_sqlite

log "starting container with target image"
if run_compose_up "$TARGET_IMAGE" && wait_healthy; then
  printf '%s\n' "$TARGET_IMAGE" > "$CURRENT_IMAGE_FILE"
  chmod 0600 "$CURRENT_IMAGE_FILE"
  log "health check passed (${HEALTH_URL}); deploy complete"
  exit 0
fi

log "ERROR: target image failed health check; recent container logs:"
docker logs --tail 50 cycle-gateway >&2 || true

if [[ -n "$PREV_IMAGE" && "$PREV_IMAGE" != "$TARGET_IMAGE" ]]; then
  log "rolling back to previous image: ${PREV_IMAGE}"
  if run_compose_up "$PREV_IMAGE" && wait_healthy; then
    log "rollback succeeded; service restored on ${PREV_IMAGE}"
  else
    log "CRITICAL: rollback to ${PREV_IMAGE} also failed health check!"
  fi
else
  log "no previous image available for rollback"
fi

exit 1
