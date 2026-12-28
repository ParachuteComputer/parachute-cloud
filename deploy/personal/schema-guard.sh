#!/usr/bin/env bash
# deploy/personal/schema-guard.sh IDENTITY_ORIGIN VAULT_ORIGIN TARGET_SCHEMA PRIVATE_DIR: deploy.sh runs it before it
# changes anything. An engine upgrade can move a vault's SQLite schema forward (T-700 C-2: 32 -> 35). That is one way:
# once a vault has opened on the new engine, an older vault worker can't read it, so the deploy can't be undone by
# deploying the old version again. This guard:
#   - fresh install (the vault worker's /health answers 404): nothing to check, exit 0, nothing asked;
#   - otherwise signs in with the owner's or an admin's key (UPGRADE_KEY_FILE, else PRIVATE_DIR/admin.key, else
#     PRIVATE_DIR/owner.key) and reads each vault's schema_version (GET /vault/<name>/api/vault; a worker that reports
#     none is older than any that does);
#   - same schema, or no vault yet: exit 0;
#   - older schema: says so loudly and refuses (exit 2) without CONFIRM_SCHEMA_UPGRADE=1 (deploy.sh
#     --confirm-schema-upgrade). With it, exports every vault first (GET /vault/<name>/api/export) into
#     PRIVATE_DIR/pre-upgrade-exports/<UTC time>/<name>.tar and refuses if any export fails;
#   - an export in format 1 (`export_format_version` in its .parachute/vault.yaml, absent = 1) means the deployed
#     worker predates door/0.9's format 2 exports (C-1, 5a69034): format 1 writes a list inside a list as comma-joined
#     text, so restoring from it can lose data. Formats >= 2 are accepted (current door/0.9 exports are format 4).
#     Refused unless ALLOW_FORMAT_1_EXPORT=1 (--allow-format-1-export);
#   - a deployed schema NEWER than this checkout's: refused (it would put an older vault worker over migrated vaults).
# Exit 0 go on, 2 refused (nothing deployed). Nothing secret printed: tokens live in a temp dir, removed on exit.
set -uo pipefail
command -v python3 >/dev/null 2>&1 || { echo "schema guard: python3 is needed to read the vaults' answers and exports; install it, then deploy again" >&2; exit 2; }
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ID="${1:?identity origin}"; ID="${ID%/}"; V="${2:?vault origin}"; V="${V%/}"
TARGET="${3:?target schema}"; PRIVATE="${4:?private dir}"
say() { echo "schema guard: $*"; }
refuse() { echo "refused: $*" >&2; exit 2; }
[[ "$TARGET" =~ ^[0-9]+$ ]] || refuse "the engine's schema version ($TARGET) is not a number"

code="$(curl -s -m 10 -o /dev/null -w '%{http_code}' "$V/health")"
case "$code" in
  404) say "no vault worker deployed yet (fresh install): nothing to check"; exit 0 ;;
  200) ;;
  *) refuse "can't tell whether a vault worker is deployed ($V/health answered ${code:-nothing}); try again" ;;
esac

KEY="${UPGRADE_KEY_FILE:-}"
if [ -z "$KEY" ]; then for f in "$PRIVATE/admin.key" "$PRIVATE/owner.key"; do [ -s "$f" ] && { KEY="$f"; break; }; done; fi
[ -n "$KEY" ] && [ -s "$KEY" ] || refuse "a vault worker is deployed: to read its schema, and export every vault before a one-way upgrade, the deploy signs in. Put the owner's or an admin's secret key file at $PRIVATE/admin.key, or set UPGRADE_KEY_FILE=<file>"

T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT; chmod 700 "$T"
json() { python3 -I -c "$1" "${@:2}"; }   # a small JSON read; the program is the first argument

# Sign in (NIP-98 on POST /account/token): the account pass goes to a curl config in T, never to a log.
bun "$HERE/nip98.ts" header "$ID/account/token" "$KEY" POST "$T/signin.curl" >/dev/null 2>&1 || refuse "couldn't sign the sign-in with $KEY"
code="$(curl -s -m 20 -o "$T/signin.json" -w '%{http_code}' -X POST -K "$T/signin.curl" "$ID/account/token")"
[ "$code" = 200 ] || refuse "sign-in at $ID answered ${code:-nothing}"
(umask 077; json 'import json,sys; t=json.load(open(sys.argv[1]))["token"]; print(f"header = \"Authorization: Bearer {t}\"\nheader = \"Content-Type: application/json\"")' "$T/signin.json" > "$T/acct.curl") \
  || refuse "the sign-in answer has no token"

code="$(curl -s -m 20 -o "$T/vaults.json" -w '%{http_code}' -K "$T/acct.curl" "$ID/account/vaults")"
[ "$code" = 200 ] || refuse "listing the vaults answered ${code:-nothing}"
NAMES="$(json 'import json,sys
for v in json.load(open(sys.argv[1]))["vaults"]: print(v["name"] if isinstance(v, dict) else v)' "$T/vaults.json")" || refuse "the vault list is not one"
for n in $NAMES; do [[ "$n" =~ ^[A-Za-z0-9._-]+$ ]] || refuse "a vault name this guard won't put in a file name"; done
[ -n "$NAMES" ] || { say "no vaults yet: nothing to migrate or export"; exit 0; }

# vault_curl <name>: a curl config holding a fresh read token for that vault (minted by the account, 0600 in T).
vault_curl() {
  local c
  c="$(curl -s -m 20 -o "$T/vt.json" -w '%{http_code}' -K "$T/acct.curl" -X POST -d "{\"scopes\":[\"vault:$1:read\"]}" "$ID/account/vaults/$1/token")"
  [ "$c" = 200 ] || return 1
  (umask 077; json 'import json,sys; print("header = \"Authorization: Bearer " + json.load(open(sys.argv[1]))["vault_token"] + "\"")' "$T/vt.json" > "$T/vault.curl")
}

LOW=""
for n in $NAMES; do
  vault_curl "$n" || refuse "couldn't get a token for vault $n"
  code="$(curl -s -m 20 -o "$T/info.json" -w '%{http_code}' -K "$T/vault.curl" "$V/vault/$n/api/vault")"
  [ "$code" = 200 ] || refuse "reading vault $n answered ${code:-nothing}"
  s="$(json 'import json,sys; v=json.load(open(sys.argv[1])).get("schema_version"); print(v if isinstance(v, int) and not isinstance(v, bool) and v >= 0 else 0)' "$T/info.json")" \
    || refuse "vault $n's answer is not JSON"
  if [ -z "$LOW" ] || [ "$s" -lt "$LOW" ]; then LOW="$s"; fi
done
SHOWN="$([ "$LOW" = 0 ] && echo "an older schema (it reports none)" || echo "schema $LOW")"
[ "$LOW" -le "$TARGET" ] || refuse "the deployed vault worker runs schema $LOW, newer than this checkout's engine ($TARGET): deploying would put an older vault worker over vaults it can't read. Pull door/0.9 and deploy from there"
[ "$LOW" -lt "$TARGET" ] || { say "the deployed vault worker runs schema $TARGET, as this engine does: no schema change"; exit 0; }

cat >&2 <<EOF
!! ONE-WAY UPGRADE: the deployed vault worker runs $SHOWN; this engine is schema $TARGET.
!! Each vault is migrated forward the first time it opens on the new worker, and an older vault worker can't read it
!! after that: deploying the old version again does not undo this upgrade.
EOF
[ "${CONFIRM_SCHEMA_UPGRADE:-0}" = 1 ] || refuse "a one-way upgrade, from $SHOWN to schema $TARGET. Run deploy.sh again with --confirm-schema-upgrade: it exports every vault to $PRIVATE/pre-upgrade-exports/ first"

OUT="$PRIVATE/pre-upgrade-exports/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$OUT" && chmod 700 "$PRIVATE/pre-upgrade-exports" "$OUT" || refuse "couldn't make $OUT"
OLDFMT=""
for n in $NAMES; do
  vault_curl "$n" || refuse "couldn't get a token to export vault $n: not upgrading (exports so far in $OUT)"
  code="$(curl -s -m 900 -o "$OUT/$n.tar" -w '%{http_code}' -K "$T/vault.curl" "$V/vault/$n/api/export")"
  [ "$code" = 200 ] || refuse "exporting vault $n answered ${code:-nothing}: not upgrading (exports so far in $OUT)"
  # The format the tar says it is, as the engine reads it: export_format_version in .parachute/vault.yaml, absent = 1.
  # Formats >= 2 are accepted for compatibility with older door/0.9 workers; current door/0.9 exports are format 4.
  fmt="$(python3 -I -c 'import re,sys,tarfile
with tarfile.open(sys.argv[1]) as t:
    m=[x for x in t.getmembers() if x.name.removeprefix("./")==".parachute/vault.yaml"]
    if not m or not m[-1].isfile(): sys.exit(1)
    text=t.extractfile(m[-1]).read().decode()
f=re.search(r"^export_format_version:\s*(\d+)\s*$", text, re.M)
print(f.group(1) if f else 1)' "$OUT/$n.tar" 2>/dev/null)" || refuse "vault $n's export is not a Parachute export (no .parachute/vault.yaml): not upgrading (kept at $OUT/$n.tar)"
  if [ "$fmt" -ge 4 ]; then
    say "exported $n ($(wc -c < "$OUT/$n.tar" | tr -d ' ') bytes, format $fmt (current))"
  else
    say "exported $n ($(wc -c < "$OUT/$n.tar" | tr -d ' ') bytes, format $fmt)"
  fi
  [ "$fmt" -ge 2 ] || OLDFMT="$OLDFMT $n"
done
if [ -n "$OLDFMT" ] && [ "${ALLOW_FORMAT_1_EXPORT:-0}" != 1 ]; then
  refuse "the deployed worker predates format 2 exports (door/0.9 C-1, 5a69034; current door/0.9 exports are format 4, formats >= 2 are accepted): the export of${OLDFMT} is format 1, which writes a list inside a list as comma-joined text, so a restore from it can lose data. Deploy door/0.9 at 5a69034 first (same schema, nothing one-way), then this upgrade; or run with --allow-format-1-export to take these format 1 exports as the backup (kept in $OUT)"
fi
say "every vault exported to $OUT${OLDFMT:+ (format 1, allowed:$OLDFMT)}; going on with the one-way upgrade to schema $TARGET"
