#!/bin/sh
# Disposable local-only fixture. Never execute on an existing database.
set -eu
cd "$(dirname "$0")"
ROOT="$(pwd)"
BIN="$ROOT/node_modules/@embedded-postgres/linux-x64/native/bin"
PGDIR="$(mktemp -d "$ROOT/native-pg-restore.XXXXXXXX")"
PWFILE="$(mktemp "$ROOT/fixture-password.XXXXXXXX")"
chmod 600 "$PWFILE"
cleanup() {
  rm -f -- "$PWFILE"
  if "$BIN/pg_ctl" -D "$PGDIR" status >/dev/null 2>&1; then
    if ! "$BIN/pg_ctl" -D "$PGDIR" -m immediate -w stop >/dev/null 2>&1; then
      echo "Disposable fixture shutdown failed; retaining its data directory." >&2
      return 1
    fi
  fi
  rm -rf -- "$PGDIR"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
ENTRY_FIXTURE_PASSWORD="$(node --input-type=module -e 'import {randomBytes} from "node:crypto";console.log(randomBytes(24).toString("hex"))')"
ENTRY_FIXTURE_PORT="$(node --input-type=module -e 'import {createServer} from "node:net";const s=createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
printf '%s\n' "$ENTRY_FIXTURE_PASSWORD" > "$PWFILE"
"$BIN/initdb" -D "$PGDIR" -U fixture --auth=scram-sha-256 --pwfile="$PWFILE" --no-locale --encoding=UTF8 > "$ROOT/fixture-init.log" 2>&1
rm -f -- "$PWFILE"
"$BIN/pg_ctl" -D "$PGDIR" -l "$ROOT/fixture-postgres.log" -o "-h 127.0.0.1 -p $ENTRY_FIXTURE_PORT -c unix_socket_directories= -c shared_buffers=32MB -c max_connections=20" -w start
env -i PATH="$PATH" LANG=C.UTF-8 ENTRY_FIXTURE_PGDIR="$PGDIR" ENTRY_FIXTURE_PASSWORD="$ENTRY_FIXTURE_PASSWORD" ENTRY_FIXTURE_PORT="$ENTRY_FIXTURE_PORT" node --experimental-strip-types combined-restore-fixture.mjs
