#!/usr/bin/env bash
# =================================================================================================
# THE NIGHTLY RESTORE TEST for Sky: opens the newest archive in a THROWAWAY container and checks the
# database it carries, so a backup is believed because it restored, not because it was written.
# The design is the owner's decision of 2026-12-03 (Canari's backup design); Canari's
# `restore-test.sh` is the model and the verdict file below has the SAME format, so the Canari daily
# report reads it the same way.
#
# WHAT IT DOES, in a scratch container made from the image Sky runs, with NO network, a read-only
# root, the unpacked archive mounted, and removed on every exit path:
#   1. unpacks sky-backup-*.tar.gz (the newest in BACKUP_DIR, or SKY_RESTORE_TEST_ARCHIVE) and
#      gunzips sky.db.gz: a truncated gzip or tar fails here;
#   2. runs the application's own `scripts/check-db-integrity.js` on it, the vetting the admin
#      import applies to a foreign file: every table and column the code reads, the rebuild mark that
#      keeps rebuild-db.js from emptying the base, no duplicate link, PRAGMA integrity_check;
#   3. reads the SENTINEL: `people` is not empty (a restore of an empty base is no restore);
#   4. checks positions.json parses as JSON when the archive has one (its absence is normal: a base
#      never laid out has none, and the manifest says so).
#
# WHAT IT NEVER TOUCHES: the production database, its container, its volume. It only reads the
# archive. `restore.sh` is the destructive one; this is its harmless twin.
#
# THE ENCRYPTED OFFSITE COPY IS NOT OPENED HERE: its private key is off the host on purpose. This
# tests the local archive that the offsite copy is made from, byte for byte, before it is encrypted.
#
# THE RESULT is a file beside the archives, `sky-restore-test.result` (key=value, the format of
# Canari's `restore-test.result`: epoch, archive, status, detail), written on success AND on
# failure, atomically. A script that dies before writing leaves the previous result to age.
#
# SCHEDULING is the host's (a crontab line after the nightly archive, a host action, never this
# file). Everything host-specific comes from the environment of that line:
#   BACKUP_DIR (the archives), SKY_RESTORE_TEST_ARCHIVE (one named archive, else the newest),
#   SKY_RESTORE_TEST_IMAGE (default: the image the running Sky container was made from; never pulled),
#   SKY_CONTAINER (as backup.sh), SKY_RESTORE_TEST_RESULT (default: beside the archives),
#   SKY_RESTORE_TEST_MEMORY, SKY_RESTORE_TEST_CPUS, SKY_RESTORE_TEST_UNPACK_FACTOR.
# =================================================================================================
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# BACKUP_DIR comes from the cron line or the deploy-written backup.env; this test never mirrors
# offsite, so the mirror settings are not demanded of it.
BACKUP_SSH_HOST="${BACKUP_SSH_HOST-}"
fail() { printf '[sky-restore-test] ERROR %s\n' "$*" >&2; exit 1; }
# shellcheck source=scripts/backup-config.sh
. "$SCRIPT_DIR/backup-config.sh"
load_backup_config

SKY_CONTAINER="${SKY_CONTAINER:-sky-sky-1}"
SKY_RESTORE_TEST_MEMORY="${SKY_RESTORE_TEST_MEMORY:-512m}"
SKY_RESTORE_TEST_CPUS="${SKY_RESTORE_TEST_CPUS:-1}"
# The unpacked database needs room: the scratch directory's free space must be this many times the
# archive's size (the database is gzip inside the archive, so a small factor suffices).
SKY_RESTORE_TEST_UNPACK_FACTOR="${SKY_RESTORE_TEST_UNPACK_FACTOR:-6}"
# The check script as the IMAGE carries it: the very code that will read the restored file.
SKY_RESTORE_TEST_CHECK_SCRIPT="${SKY_RESTORE_TEST_CHECK_SCRIPT:-/app/scripts/check-db-integrity.js}"
CONTAINER_PREFIX="sky-restore-test-"
RESULT_FILE="${SKY_RESTORE_TEST_RESULT:-$BACKUP_DIR/sky-restore-test.result}"

log() { printf '%s [sky-restore-test] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }

ARCHIVE_NAME=""
WORK=""
CONTAINER="${CONTAINER_PREFIX}$$"

# `write_result STATUS DETAIL` records the verdict atomically; a failed write is itself loud and
# returns non-zero (the caller exits non-zero too: the cron mail is the only other witness).
write_result() {
  local status="$1" detail="$2" tmp
  tmp="$RESULT_FILE.tmp.$$"
  if {
    printf 'epoch=%s\n' "$(date +%s)"
    printf 'archive=%s\n' "$ARCHIVE_NAME"
    printf 'status=%s\n' "$status"
    printf 'detail=%s\n' "$(printf '%s' "$detail" | tr '\n' ' ' | cut -c1-300)"
  } >"$tmp" && mv "$tmp" "$RESULT_FILE"; then
    log "result written: status=$status archive=${ARCHIVE_NAME:-none} ($detail)"
  else
    log "ERROR: cannot write $RESULT_FILE - the report will see a stale or missing result"
    rm -f "$tmp"
    return 1
  fi
}

# `sweep_stale_containers` removes scratch containers a killed run left behind. The allowlist is the
# name prefix this script owns; nothing else on the shared host is listed, let alone removed.
sweep_stale_containers() {
  local name
  while read -r name; do
    case "$name" in
      "$CONTAINER_PREFIX"*)
        [ "$name" != "$CONTAINER" ] || continue
        log "sweep: removing the stale scratch container $name"
        docker rm -f "$name" >/dev/null 2>&1 || log "sweep: cannot remove $name (left for the next run)"
        ;;
    esac
  done < <(docker ps -a --filter "name=$CONTAINER_PREFIX" --format '{{.Names}}' 2>/dev/null)
}

cleanup() {
  log "cleanup: removing the scratch container and directory"
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  [ -z "$WORK" ] || rm -rf "$WORK"
}
trap cleanup EXIT

# `fail_run DETAIL` records the failure and stops: the exit status is the cron mail's, the file is the report's.
fail_run() {
  log "FAILED: $1"
  write_result failed "$1"
  exit 1
}

main() {
  log "start: BACKUP_DIR=$BACKUP_DIR"
  sweep_stale_containers
  local archive
  archive="${SKY_RESTORE_TEST_ARCHIVE:-$(find "$BACKUP_DIR" -maxdepth 1 -name 'sky-backup-*.tar.gz' -type f 2>/dev/null | sort | tail -1)}"
  if [ -z "$archive" ] || [ ! -r "$archive" ]; then
    log "decision: no readable archive in $BACKUP_DIR"
    fail_run "no readable sky-backup-*.tar.gz in the backup directory"
  fi
  ARCHIVE_NAME="$(basename "$archive")"
  log "decision: testing the newest archive $ARCHIVE_NAME"

  WORK="$(mktemp -d)" || fail_run "cannot create a scratch directory"
  local need_kb free_kb
  need_kb=$(( ($(stat -c %s "$archive") / 1024 + 1) * SKY_RESTORE_TEST_UNPACK_FACTOR ))
  free_kb="$(df -Pk "$WORK" | awk 'NR==2 {print $4}')"
  log "decision: unpacking needs ${need_kb} KB, ${free_kb:-unknown} KB free in $WORK"
  [ "${free_kb:-0}" -ge "$need_kb" ] || fail_run "not enough free space to unpack the archive (${need_kb} KB needed, ${free_kb:-0} KB free)"
  tar -xzf "$archive" -C "$WORK" 2>"$WORK/tar.err" || fail_run "the archive does not unpack: $(head -c 200 "$WORK/tar.err")"
  [ -s "$WORK/sky.db.gz" ] || fail_run "the archive has no sky.db.gz"
  [ -s "$WORK/MANIFEST.txt" ] || fail_run "the archive has no MANIFEST.txt"
  gzip -dc "$WORK/sky.db.gz" >"$WORK/sky.db" 2>"$WORK/gzip.err" || fail_run "sky.db.gz does not decompress: $(head -c 200 "$WORK/gzip.err")"
  [ -s "$WORK/sky.db" ] || fail_run "sky.db is empty after decompression"
  rm -f "$WORK/sky.db.gz" "$WORK/tar.err" "$WORK/gzip.err"

  local image="${SKY_RESTORE_TEST_IMAGE:-}"
  if [ -z "$image" ]; then
    image="$(docker inspect --format '{{.Config.Image}}' "$SKY_CONTAINER" 2>/dev/null)"
    log "decision: image taken from the running container $SKY_CONTAINER: ${image:-none}"
  fi
  [ -n "$image" ] || fail_run "no scratch image: SKY_RESTORE_TEST_IMAGE is unset and the Sky container is not found"
  # The image must already be on the host: a pull on the shared host is an install, which needs the
  # IT department's agreement. `--pull=never` makes a floating tag unable to cause one.
  docker image inspect "$image" >/dev/null 2>&1 || fail_run "the scratch image is not on the host (it is never pulled here)"

  log "checking sky.db in a scratch container (no network, read-only)"
  local out rc=0
  # Runs as the host user that owns the scratch directory (so the container reads it without the
  # directory being world-readable) and mounts it writable: a base kept in WAL mode needs its -shm
  # file even to be read. `--entrypoint bun` bypasses the image's start chain, which would run
  # the migrations on start: only the check runs.
  out="$(docker run --rm --pull=never --name "$CONTAINER" --network none --read-only --tmpfs /tmp \
    --user "$(id -u):$(id -g)" \
    --memory "$SKY_RESTORE_TEST_MEMORY" --cpus "$SKY_RESTORE_TEST_CPUS" \
    -v "$WORK":/restore --entrypoint bun "$image" \
    "$SKY_RESTORE_TEST_CHECK_SCRIPT" /restore/sky.db 2>&1)" || rc=$?
  if [ "$rc" -ne 0 ]; then
    # check-db-integrity.js names tables, columns and counts, never a row: safe for the result.
    log "check output: $out"
    fail_run "the restored sky.db is not usable (exit $rc): $(printf '%s' "$out" | tr '\n' ' ' | cut -c1-200)"
  fi
  log "check output: $out"

  local people
  people="$(printf '%s' "$out" | sed -n 's/.*, \([0-9][0-9]*\) fiche(s)\..*/\1/p' | tail -1)"
  [ "${people:-0}" -gt 0 ] || fail_run "sentinel: the restored people table is empty or its count was not read"
  log "sentinel: people=$people"

  local positions=absent
  if [ -e "$WORK/positions.json" ]; then
    docker run --rm --pull=never --network none --read-only --tmpfs /tmp --user "$(id -u):$(id -g)" \
      -v "$WORK":/restore:ro --entrypoint bun "$image" \
      -e 'JSON.parse(require("fs").readFileSync("/restore/positions.json","utf8"))' >/dev/null 2>&1 ||
      fail_run "positions.json in the archive is not valid JSON"
    positions=valid
  else
    log "no positions.json in this archive: normal for a base never laid out"
  fi

  write_result ok "sky.db restored (people=$people, positions.json $positions)" || exit 1
  log "done: $ARCHIVE_NAME restored and verified"
}

main "$@"
