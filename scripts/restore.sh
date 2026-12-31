#!/usr/bin/env bash
#
# Restore Sky's database from an archive written by backup.sh.
#
#   <deploy-dir>/scripts/restore.sh --yes                     # the newest LOCAL archive
#   <deploy-dir>/scripts/restore.sh --yes --offsite           # the newest archive on the offsite mirror
#   <deploy-dir>/scripts/restore.sh --yes --archive <path>    # that archive
#
# DESTRUCTIVE: replaces database/sky.db and positions.json. Requires --yes. Each
# file it replaces is kept beside it as <name>.before-restore-<timestamp>. Where the archive comes from is always NAMED on the
# command line - it never falls back from local to offsite, because a restore that silently took
# an older copy from elsewhere is one nobody can reason about afterwards. The offsite archive is
# encrypted: --offsite needs RESTORE_GPG_KEY_FILE (the off-host private key, a file).
#
set -euo pipefail

# The deploy syncs this script into <deploy-dir>/scripts, so its parent IS the deploy directory.
SKY_DIR="${SKY_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
DB_DIR="${DB_DIR:-$SKY_DIR/database}"
COMPOSE="docker compose -f $SKY_DIR/docker-compose.prod.yml --project-directory $SKY_DIR"
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=10)

log() { printf '[sky-restore] %s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }
fail() { printf '[sky-restore] ERROR %s\n' "$*" >&2; exit 1; }

# Where the archives are: the same deploy-written backup.env backup.sh reads (backup-config.sh).
# shellcheck source=scripts/backup-config.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/backup-config.sh"
load_backup_config
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/encrypt-offsite.sh
. "$SCRIPT_DIR/encrypt-offsite.sh"

CONFIRM=no SOURCE=local ARCHIVE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --yes) CONFIRM=yes ;;
    --offsite) SOURCE=offsite ;;
    --archive) SOURCE=path; ARCHIVE="${2:-}"; shift ;;
    *) fail "unknown option: $1" ;;
  esac
  shift
done
[ "$CONFIRM" = yes ] || fail "DESTRUCTIVE operation. Re-run with --yes"

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

case "$SOURCE" in
  local)
    # The timestamp in the name sorts as a string, so the newest archive is the last one by name.
    ARCHIVE="$(find "$BACKUP_DIR" -maxdepth 1 -name 'sky-backup-*.tar.gz' -type f | sort | tail -1)"
    [ -n "$ARCHIVE" ] || fail "no local archive in $BACKUP_DIR - name one with --archive, or use --offsite"
    ;;
  offsite)
    # shellcheck disable=SC2029
    latest="$(ssh "${SSH_OPTS[@]}" "$BACKUP_SSH_HOST" "find '$BACKUP_SSH_PATH' -maxdepth 1 \\( -name 'sky-backup-*.tar.gz' -o -name 'sky-backup-*.tar.gz.gpg' \\) -type f | sort | tail -1")"
    [ -n "$latest" ] || fail "no archive on ${BACKUP_SSH_HOST}:${BACKUP_SSH_PATH}"
    rsync -a -e "ssh ${SSH_OPTS[*]}" "${BACKUP_SSH_HOST}:${latest}" "$STAGE/"
    ARCHIVE="$STAGE/$(basename "$latest")"
    ;;
  path)
    [ -f "$ARCHIVE" ] || fail "--archive needs an existing file, got '${ARCHIVE}'"
    ;;
esac
# The mirror holds ENCRYPTED archives since 2026-12-31 (and --archive may name one); the private key is off the host and is
# handed over as a FILE for the length of the restore (RESTORE_GPG_KEY_FILE, optionally
# RESTORE_GPG_PASSPHRASE_FILE). An older plain archive still on the mirror is used as it is.
case "$ARCHIVE" in
  *.gpg)
    log "Decrypting $ARCHIVE (private key from RESTORE_GPG_KEY_FILE)"
    # The plain copy lands in the stage (removed on exit), never beside the encrypted one.
    PLAIN="$STAGE/$(basename "${ARCHIVE%.gpg}")"
    decrypt_offsite "$ARCHIVE" "$PLAIN" || fail "cannot decrypt the archive"
    ARCHIVE="$PLAIN"
    ;;
esac
log "Restoring from $ARCHIVE"

# backup.sh archives `-C <stage> .`, so members are `./sky.db.gz` and `./MANIFEST.txt`: extract all
# of it and check for the two files, rather than naming members whose prefix is an implementation detail.
tar xzf "$ARCHIVE" -C "$STAGE" || fail "cannot read archive: $ARCHIVE"
if [ ! -f "$STAGE/sky.db.gz" ] || [ ! -f "$STAGE/MANIFEST.txt" ]; then
  fail "not a backup.sh archive: $ARCHIVE"
fi
sed 's/^/  /' "$STAGE/MANIFEST.txt"
gunzip "$STAGE/sky.db.gz"

log "Stopping Sky..."
$COMPOSE stop sky
mkdir -p "$DB_DIR"
STAMP="$(date '+%Y%m%d-%H%M%S')"
# Replace each file's CONTENT and keep its inode, owner and mode: the container writes them, and a
# restored file carrying the stage's owner is a database that reads and cannot be written.
put() {
  local name="$1" dest="$DB_DIR/$1"
  [ -f "$dest" ] && cp -p "$dest" "$dest.before-restore-$STAMP"
  cat "$STAGE/$name" >"$dest"
  log "Restored -> $dest"
}
put sky.db
if [ -f "$STAGE/positions.json" ]; then
  put positions.json
else
  log "archive has no positions.json - the map lays out again at the next mutation, or POST /api/admin/positions/recalc"
fi

log "Starting Sky..."
$COMPOSE up -d sky
log "Restore complete."
