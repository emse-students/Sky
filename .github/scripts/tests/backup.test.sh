#!/usr/bin/env bash
#
# Self-tests for the offsite encryption (`scripts/encrypt-offsite.sh`, as `scripts/backup.sh` uses
# it) and the nightly restore test (`scripts/restore-test.sh`), asserted on BOTH sides of each
# decision: a gate known to pass is not a gate known to be able to refuse.
#
# NO DOCKER, NO NETWORK, NO REAL KEY. `docker`, `rsync` and `ssh` are fakes on `PATH`. The fake
# `docker run` stands in for two containers: gpg (it writes an armored fake message, or fails on
# demand) and bun (it runs the REAL `bun` and the REAL `scripts/check-db-integrity.js` on the host,
# so a database the check refuses is refused here by the same code that refuses it in production).
# Needs `bun` on PATH (CI sets it up before this step).
#
# Usage: .github/scripts/tests/backup.test.sh   (no arguments)
set -uo pipefail

root=$(cd "$(dirname "$0")/../../.." && pwd)
scripts="$root/scripts"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin" "$work/home"
failures=0

pass() { echo "PASS $1"; }
flunk() {
  echo "FAIL $1"
  [ -z "${2:-}" ] || echo "     ${2//$'\n'/$'\n'     }"
  failures=$((failures + 1))
}
# check WHAT CONDITION-EXIT-CODE [OUTPUT]
check() { if [ "$2" -eq 0 ]; then pass "$1"; else flunk "$1" "${3:-}"; fi; }

# --- fixtures -----------------------------------------------------------------------------------
# A real Sky database: the shipped schema, the rebuild mark, one person.
make_db() {
  local path="$1" people="$2"
  rm -f "$path"
  SCHEMA="$root/database/schema.sql" DB="$path" PEOPLE="$people" bun -e '
    const { Database } = require("bun:sqlite");
    const fs = require("fs");
    const db = new Database(process.env.DB);
    db.exec(fs.readFileSync(process.env.SCHEMA, "utf8"));
    db.exec("INSERT OR REPLACE INTO metadata (key, value) VALUES (\"rebuild_v1_done\", \"1\")");
    for (let i = 0; i < Number(process.env.PEOPLE); i++) {
      db.prepare("INSERT INTO people (first_name, last_name, level) VALUES (?, ?, ?)").run("A" + i, "B" + i, "1A");
    }
    db.close();
  ' || { echo "cannot build the fixture database"; exit 2; }
}

# An archive laid out like backup.sh's: `-C stage .` with sky.db.gz, MANIFEST.txt, positions.json.
make_archive() {
  local dir="$1" db="$2" positions="${3:-}" stage
  stage=$(mktemp -d "$work/stage.XXXXXX")
  gzip -c "$db" >"$stage/sky.db.gz"
  printf 'Sky backup\n' >"$stage/MANIFEST.txt"
  [ -z "$positions" ] || printf '%s' "$positions" >"$stage/positions.json"
  tar czf "$dir/sky-backup-20261231-044500.tar.gz" -C "$stage" .
  rm -rf "$stage"
}

# --- the fakes ----------------------------------------------------------------------------------
cat >"$work/bin/docker" <<'FAKE'
#!/usr/bin/env bash
echo "docker $*" >>"$FAKE_LOG"
case "$1" in
  ps) exit 0 ;;
  rm) exit 0 ;;
  compose) exit 0 ;;
  build) exit 0 ;;
  inspect)
    [ "${FAKE_NO_CONTAINER:-}" = 1 ] && exit 1
    printf 'fake-sky-image\n'; exit 0 ;;
  image) [ "${FAKE_NO_IMAGE:-}" = 1 ] && exit 1; exit 0 ;;
  exec)
    case "$*" in
      *"test -f"*) exit 1 ;;   # no positions.json in the container
      *) exit 0 ;;
    esac ;;
  cp)
    # `docker cp container:/path dest`: hand over the fixture as the VACUUM INTO snapshot.
    cp "$FAKE_DB" "${3}" ; exit 0 ;;
  run)
    shift
    if [[ " $* " == *" --entrypoint bun "* ]]; then
      # The bun container: map /restore to the host dir and the image's script to the repo's, run real bun.
      mount=""; args=()
      while [ $# -gt 0 ]; do
        case "$1" in
          -v) mount="${2%%:*}"; shift 2 ;;
          --entrypoint) shift 2; shift; break ;; # drops the entrypoint value and the image name
          --name|--network|--memory|--cpus|--user|--tmpfs) shift 2 ;;
          *) shift ;;
        esac
      done
      for a in "$@"; do
        a="${a/\/app\/scripts\/check-db-integrity.js/$FAKE_CHECK_SCRIPT}"
        args+=("${a//\/restore/$mount}")
      done
      exec bun "${args[@]}"
    fi
    # The gpg container. Import: accepted. Decrypt: the fake armor read back. Encrypt: it must have
    # been asked to --encrypt to a --recipient-file, and (always) with no network.
    [[ " $* " == *" --network none "* ]] || { echo "gpg container with a network" >&2; exit 4; }
    if [[ " $* " == *" --import "* ]]; then exit 0; fi
    if [[ " $* " == *" --decrypt "* ]]; then sed '1d;$d' | base64 -d; exit $?; fi
    [[ " $* " == *" --encrypt "* && " $* " == *" --recipient-file "* ]] || { echo "gpg not asked to encrypt to a recipient file" >&2; exit 3; }
    case "${FAKE_GPG:-ok}" in
      fail) cat >/dev/null; exit 2 ;;
      gzip) cat | gzip -c; exit 0 ;;
      *) printf -- '-----BEGIN PGP MESSAGE-----\n'; cat | base64; printf -- '-----END PGP MESSAGE-----\n'; exit 0 ;;
    esac ;;
esac
exit 0
FAKE
cat >"$work/bin/rsync" <<'FAKE'
#!/usr/bin/env bash
echo "rsync $*" >>"$FAKE_LOG"
src="${@: -2:1}"
cp "$src" "$FAKE_MIRROR/"
exit "${FAKE_RSYNC_STATUS:-0}"
FAKE
cat >"$work/bin/ssh" <<'FAKE'
#!/usr/bin/env bash
echo "ssh $*" >>"$FAKE_LOG"
exit 0
FAKE
chmod +x "$work/bin/docker" "$work/bin/rsync" "$work/bin/ssh"

export FAKE_LOG="$work/fake.log"
export FAKE_MIRROR="$work/mirror"
export FAKE_CHECK_SCRIPT="$scripts/check-db-integrity.js"
export HOME="$work/home"
export PATH="$work/bin:$PATH"
mkdir -p "$FAKE_MIRROR"
make_db "$work/good.db" 3
make_db "$work/empty.db" 0
export FAKE_DB="$work/good.db"

pubkey="$work/recipient.pub"
printf -- '-----BEGIN PGP PUBLIC KEY BLOCK-----\nabc\n-----END PGP PUBLIC KEY BLOCK-----\n' >"$pubkey"
privkey="$work/private.asc"
printf -- '-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc\n-----END PGP PRIVATE KEY BLOCK-----\n' >"$privkey"

# ================================================================================================
echo "=== the offsite copy is encrypted, and never falls back to plain ==="
run_backup() { # $1 backup dir, $2 recipient file; prints the output, returns the exit code
  BACKUP_DIR="$1" BACKUP_SSH_HOST='backup@mirror.invalid' BACKUP_SSH_PATH='/srv/mirror' \
    BACKUP_GPG_RECIPIENT_FILE="$2" BACKUP_ENV_FILE="$work/none.env" \
    bash "$scripts/backup.sh" 2>&1
}

bdir="$work/b1"; mkdir -p "$bdir"; rm -f "$FAKE_MIRROR"/*
out=$(run_backup "$bdir" "$pubkey"); rc=$?
check 'a backup with a public key succeeds' "$rc" "$out"
n_gpg=$(find "$FAKE_MIRROR" -name 'sky-backup-*.tar.gz.gpg' | wc -l)
n_plain=$(find "$FAKE_MIRROR" -name 'sky-backup-*.tar.gz' | wc -l)
if [ "$n_gpg" -eq 1 ] && [ "$n_plain" -eq 0 ]; then rc_=0; else rc_=1; fi; check 'the mirror receives the .gpg and no plain archive' "$rc_" "gpg=$n_gpg plain=$n_plain"
head -1 "$FAKE_MIRROR"/*.gpg | grep -q 'BEGIN PGP MESSAGE'; rc_=$?; check 'the mirrored file is an armored message' "$rc_"
if [ -z "$(find "$bdir" -name '*.gpg')" ]; then rc_=0; else rc_=1; fi; check 'no encrypted temp file is left in the backup directory' "$rc_"
if [ -n "$(find "$bdir" -name 'sky-backup-*.tar.gz')" ]; then rc_=0; else rc_=1; fi; check 'the local archive stays plain, as decided' "$rc_"

for case_ in 'private key:'"$privkey" 'missing file:'"$work/absent.pub"; do
  label="${case_%%:*}"; keyfile="${case_#*:}"
  bdir="$work/b-$label"; mkdir -p "$bdir"; rm -f "$FAKE_MIRROR"/*; : >"$FAKE_LOG"
  out=$(run_backup "$bdir" "$keyfile"); rc=$?
  if [ "$rc" -ne 0 ]; then rc_=0; else rc_=1; fi; check "a $label stops the run" "$rc_" "$out"
  [ -z "$(ls "$FAKE_MIRROR")" ] && ! grep -q '^rsync' "$FAKE_LOG"; rc_=$?; check "a $label sends nothing offsite" "$rc_"
  if [ -n "$(find "$bdir" -name 'sky-backup-*.tar.gz')" ]; then rc_=0; else rc_=1; fi; check "a $label still leaves the local archive" "$rc_"
done

bdir="$work/b-gpgfail"; mkdir -p "$bdir"; rm -f "$FAKE_MIRROR"/*; : >"$FAKE_LOG"
out=$(FAKE_GPG=fail run_backup "$bdir" "$pubkey"); rc=$?
if [ "$rc" -ne 0 ] && [ -z "$(ls "$FAKE_MIRROR")" ]; then rc_=0; else rc_=1; fi; check 'a gpg failure stops the run and sends nothing' "$rc_" "$out"
if [ -z "$(find "$bdir" -name '*.gpg')" ]; then rc_=0; else rc_=1; fi; check 'a gpg failure leaves no half-written encrypted file' "$rc_"

bdir="$work/b-gzip"; mkdir -p "$bdir"; rm -f "$FAKE_MIRROR"/*
out=$(FAKE_GPG=gzip run_backup "$bdir" "$pubkey"); rc=$?
if [ "$rc" -ne 0 ] && [ -z "$(ls "$FAKE_MIRROR")" ]; then rc_=0; else rc_=1; fi; check 'an "encryption" that produced a gzip stream is refused' "$rc_" "$out"

bdir="$work/b-rsyncfail"; mkdir -p "$bdir"; rm -f "$FAKE_MIRROR"/*
out=$(FAKE_RSYNC_STATUS=1 run_backup "$bdir" "$pubkey"); rc=$?
if [ "$rc" -ne 0 ] && [ -z "$(find "$bdir" -name '*.gpg')" ]; then rc_=0; else rc_=1; fi; check 'a failed rsync fails the run and leaves no encrypted file behind' "$rc_" "$out"
if [ -n "$(find "$bdir" -name 'sky-backup-*.tar.gz')" ]; then rc_=0; else rc_=1; fi; check 'a failed rsync still leaves the local archive' "$rc_"

bdir="$work/b-relative"; mkdir -p "$bdir"; rm -f "$FAKE_MIRROR"/*
out=$(run_backup "$bdir" "relative/key.pub"); rc=$?
if [ "$rc" -ne 0 ] && [ -z "$(ls "$FAKE_MIRROR")" ]; then rc_=0; else rc_=1; fi; check 'a relative recipient path is refused and nothing is sent' "$rc_" "$out"
echo "$out" | grep -q 'chemin absolu'; rc_=$?; check 'the relative-path refusal says why' "$rc_" "$out"

bdir="$work/b-prune"; mkdir -p "$bdir"; : >"$bdir/sky-backup-19990101-000000.tar.gz.gpg"; touch -d '2000-01-01' "$bdir/sky-backup-19990101-000000.tar.gz.gpg"
: >"$bdir/other-19990101.tar.gz.gpg"; touch -d '2000-01-01' "$bdir/other-19990101.tar.gz.gpg"
out=$(run_backup "$bdir" "$pubkey"); rc=$?
if [ ! -e "$bdir/sky-backup-19990101-000000.tar.gz.gpg" ] && [ -e "$bdir/other-19990101.tar.gz.gpg" ]; then rc_=0; else rc_=1; fi; check 'a stale .gpg left locally is pruned, a foreign file is not' "$rc_" "$out"

# ================================================================================================
echo "=== restore.sh opens an encrypted archive ==="
rdir="$work/rs"; mkdir -p "$rdir/db"; make_archive "$rdir" "$work/good.db" '{"1":[0,0]}'
plain="$rdir/sky-backup-20261231-044500.tar.gz"
{ printf -- '-----BEGIN PGP MESSAGE-----\n'; base64 <"$plain"; printf -- '-----END PGP MESSAGE-----\n'; } >"$rdir/enc.tar.gz.gpg"
run_restore() { # extra env via the caller; $1 archive
  SKY_DIR="$rdir" DB_DIR="$rdir/db" BACKUP_DIR="$rdir" BACKUP_SSH_HOST='' BACKUP_ENV_FILE="$work/none.env" \
    bash "$scripts/restore.sh" --yes --archive "$1" 2>&1
}
out=$(run_restore "$rdir/enc.tar.gz.gpg"); rc=$?
check 'an encrypted archive without the private key is refused' "$([ "$rc" -ne 0 ] && echo 0 || echo 1)" "$out"
if [ ! -e "$rdir/db/sky.db" ]; then rc_=0; else rc_=1; fi; check 'a refused decryption touches no database' "$rc_"
out=$(RESTORE_GPG_KEY_FILE="$privkey" run_restore "$rdir/enc.tar.gz.gpg"); rc=$?
check 'an encrypted archive with the private key restores' "$rc" "$out"
cmp -s "$rdir/db/sky.db" "$work/good.db"; rc_=$?; check 'the restored sky.db is the one that was archived' "$rc_"
if [ -s "$rdir/db/positions.json" ]; then rc_=0; else rc_=1; fi; check 'positions.json is restored too' "$rc_"
if [ -z "$(find "$rdir" -maxdepth 1 -name '*.tar.gz' ! -name 'sky-backup-*')" ]; then rc_=0; else rc_=1; fi; check 'the decrypted copy is not left beside the encrypted one' "$rc_"

# ================================================================================================
echo "=== the nightly restore test ==="
run_rt() { # $1 backup dir; env passes through; prints the output, returns the exit code
  BACKUP_DIR="$1" BACKUP_SSH_HOST='' BACKUP_ENV_FILE="$work/none.env" \
    bash "$scripts/restore-test.sh" 2>&1
}
result_of() { sed -n "s/^$2=//p" "$1/sky-restore-test.result"; }

rdir="$work/r-good"; mkdir -p "$rdir"; make_archive "$rdir" "$work/good.db" '{"1":[0,0]}'
out=$(run_rt "$rdir"); rc=$?
check 'a good archive restores' "$rc" "$out"
if [ "$(result_of "$rdir" status)" = ok ]; then rc_=0; else rc_=1; fi; check 'the verdict says status=ok' "$rc_" "$(cat "$rdir/sky-restore-test.result" 2>&1)"
if [ "$(result_of "$rdir" archive)" = sky-backup-20261231-044500.tar.gz ]; then rc_=0; else rc_=1; fi; check 'the verdict names the archive' "$rc_"
result_of "$rdir" detail | grep -q 'people=3'; rc_=$?; check 'the verdict carries the people count' "$rc_"
grep -q '^epoch=[0-9][0-9]*$' "$rdir/sky-restore-test.result"; rc_=$?; check 'the verdict has an epoch (the format of the Canari verdict)' "$rc_"
if [ "$(sed 's/=.*//' "$rdir/sky-restore-test.result" | tr '\n' ' ')" = 'epoch archive status detail ' ]; then rc_=0; else rc_=1; fi; check 'the verdict has exactly the four keys, in order' "$rc_"
grep -q -- '--network none' "$FAKE_LOG"; rc_=$?; check 'the scratch container runs with no network' "$rc_"

rdir="$work/r-nopos"; mkdir -p "$rdir"; make_archive "$rdir" "$work/good.db"
out=$(run_rt "$rdir"); rc=$?
check 'an archive without positions.json still restores (a base never laid out)' "$rc" "$out"

expect_failure() { # $1 label, $2 dir, $3 expected text in the detail
  local out rc
  out=$(run_rt "$2"); rc=$?
  if [ "$rc" -ne 0 ]; then rc_=0; else rc_=1; fi; check "$1: the run exits non-zero" "$rc_" "$out"
  if [ "$(result_of "$2" status)" = failed ]; then rc_=0; else rc_=1; fi; check "$1: the verdict says status=failed" "$rc_"
  result_of "$2" detail | grep -qi "$3"; rc_=$?; check "$1: the detail names the cause" "$rc_" "$(result_of "$2" detail)"
}

rdir="$work/r-empty"; mkdir -p "$rdir"; make_archive "$rdir" "$work/empty.db"
expect_failure 'an archive whose people table is empty' "$rdir" 'people'

rdir="$work/r-corrupt"; mkdir -p "$rdir"; printf 'not a sqlite database at all, just text\n' >"$work/junk.db"; make_archive "$rdir" "$work/junk.db"
expect_failure 'an archive holding a file that is no database' "$rdir" 'not usable'

rdir="$work/r-nomark"; mkdir -p "$rdir"; cp "$work/good.db" "$work/nomark.db"
bun -e 'const { Database } = require("bun:sqlite"); const d = new Database(process.argv[1]); d.exec("DELETE FROM metadata"); d.close();' "$work/nomark.db"
make_archive "$rdir" "$work/nomark.db"
expect_failure 'a base without the rebuild mark (rebuild-db.js would empty it)' "$rdir" 'not usable'

rdir="$work/r-badpos"; mkdir -p "$rdir"; make_archive "$rdir" "$work/good.db" '{not json'
expect_failure 'an archive with a positions.json that does not parse' "$rdir" 'positions'

rdir="$work/r-trunc"; mkdir -p "$rdir"; make_archive "$rdir" "$work/good.db"
head -c 100 "$rdir/sky-backup-20261231-044500.tar.gz" >"$rdir/t.part" && mv "$rdir/t.part" "$rdir/sky-backup-20261231-044500.tar.gz"
expect_failure 'a truncated archive' "$rdir" 'unpack\|sky.db.gz'

rdir="$work/r-none"; mkdir -p "$rdir"
expect_failure 'a directory with no archive' "$rdir" 'no readable'

rdir="$work/r-noimage"; mkdir -p "$rdir"; make_archive "$rdir" "$work/good.db"
FAKE_NO_IMAGE=1 expect_failure 'a scratch image that is not on the host (never pulled)' "$rdir" 'never pulled'

rdir="$work/r-nocontainer"; mkdir -p "$rdir"; make_archive "$rdir" "$work/good.db"
FAKE_NO_CONTAINER=1 expect_failure 'no image named and no running container to read it from' "$rdir" 'no scratch image'

echo
if [ "$failures" -ne 0 ]; then
  echo "$failures failure(s)"
  exit 1
fi
echo "all passed"
