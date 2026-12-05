#!/usr/bin/env bash
# scripts/release/cutover-mcp-routes.sh: narrow one-shot helper for T-573's two removed my.parachute.computer /mcp*
# zone routes (PR #496).
#
# PR #496 moved `my.parachute.computer/mcp*` and `my.parachute.computer/.well-known/oauth-protected-resource/mcp*`
# from `parachute-vault-do` (zone routes) to `parachute-identity` (Custom Domain + VAULT_SERVICE binding).
# `scripts/release/prod-job.sh` normally uses `check-triggers.sh` + `versions upload/deploy`, which cannot remove zone
# routes. This helper provides the exact, narrow cutover operations so `prod-job.sh` can execute the cutover with zero
# downtime and routes-first rollback:
#
#   cutover-mcp-routes.sh verify-diff <cloud-checkout> <live-ref> <new-ref>
#     Exit 0 ONLY if the sole trigger/route/cron/DO diff between <live-ref> and <new-ref> across both wrangler.tomls is
#     the removal of those exact two `my.parachute.computer` `/mcp*` routes from `workers/vault/wrangler.toml`. Refuses
#     any other diff (exit 2).
#
#   cutover-mcp-routes.sh delete <state-file>
#     Under a sealed `workers-routes-write` child key, lists zone routes for `parachute.computer` (using CF_ZONE_ID if
#     set, else resolving the zone by name), verifies BOTH exact patterns exist and point to `parachute-vault-do`, and
#     deletes ONLY those two route IDs. Records each route `{zone_id, id, pattern, script}` to <state-file> just before
#     its DELETE, so a partial failure (or a lost answer) still rolls back cleanly.
#
#   cutover-mcp-routes.sh restore <state-file>
#     Under a sealed `workers-routes-write` child key, idempotently re-creates every route recorded in <state-file>
#     (`POST /zones/{zone_id}/workers/routes`) and verifies all recorded patterns exist on the zone pointing to their
#     original script. Called FIRST during rollback, before rolling back workers.
#
#   cutover-mcp-routes.sh run <cloud-checkout> <sha> <evidence-dir> <staging-evidence-dir>
#     Convenience wrapper: runs `CUTOVER_DROP_MCP_ROUTES=1 bash scripts/release/prod-job.sh ...`.
#
# Nothing secret is ever printed; the sealed child key is passed to curl via `-H @-` on stdin (never in argv).
set -uo pipefail

R="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PY="${PY:-$HOME/REPOS/hermes-agent/.venv/bin/python}"
SEALED="${SEALED:-$HOME/Code/uni-ops/sealed/cli.py}"
SEALED_WORKDIR="${SEALED_WORKDIR:-$HOME/Code/uni-ops}"
ROUTES_KEY_TEMPLATE="${ROUTES_KEY_TEMPLATE:-workers-routes-write}"
CF_API_BASE="${CF_API_BASE:-https://api.cloudflare.com/client/v4}"
CF_ZONE_NAME="${CF_ZONE_NAME:-parachute.computer}"
EXPECTED_SCRIPT="parachute-vault-do"
# A fresh sealed child key can take up to 30 s to go live (prod-job.sh): retry for about a minute, as the bunx shim does.
CUTOVER_TRIES="${CUTOVER_TRIES:-6}"
CUTOVER_RETRY_S="${CUTOVER_RETRY_S:-10}"

ROUTE_1="my.parachute.computer/mcp*"
ROUTE_2="my.parachute.computer/.well-known/oauth-protected-resource/mcp*"

usage() {
  cat >&2 <<'EOF'
usage:
  cutover-mcp-routes.sh verify-diff <cloud-checkout> <live-ref> <new-ref>
  cutover-mcp-routes.sh delete <state-file>
  cutover-mcp-routes.sh restore <state-file>
  cutover-mcp-routes.sh run <cloud-checkout> <sha> <evidence-dir> <staging-evidence-dir>
EOF
  exit 2
}

pick_triggers() {
  local checkout="$1" ref="$2" worker="$3"
  git -C "$checkout" show "$ref:workers/$worker/wrangler.toml" \
    | grep -vE '^\s*#' \
    | grep -E 'crons|routes|pattern|custom_domain|zone_name|zone_id|new_sqlite_classes|new_classes|deleted_classes|renamed_classes|transferred_classes|^\s*tag\s*=|^\[\[?(env\.staging\.)?(triggers|migrations|routes)' \
    || true
}

cmd_verify_diff() {
  local checkout="${1:?verify-diff <cloud-checkout> <live-ref> <new-ref>}"
  local live_ref="${2:?live-ref}"
  local new_ref="${3:?new-ref}"

  local id_a id_b v_a v_b
  id_a="$(pick_triggers "$checkout" "$live_ref" identity)"
  id_b="$(pick_triggers "$checkout" "$new_ref" identity)"
  if [ "$id_a" != "$id_b" ]; then
    echo "refused: identity routes/domains/crons/DO migrations differ between ${live_ref:0:7} and ${new_ref:0:7}" >&2
    diff <(printf '%s\n' "$id_a") <(printf '%s\n' "$id_b") >&2 || true
    exit 2
  fi

  v_a="$(pick_triggers "$checkout" "$live_ref" vault)"
  v_b="$(pick_triggers "$checkout" "$new_ref" vault)"

  VAULT_A="$v_a" VAULT_B="$v_b" ZONE_NAME="$CF_ZONE_NAME" R1="$ROUTE_1" R2="$ROUTE_2" \
    python3 -I -c '
import os, sys

def clean(text):
    return [line.strip() for line in text.splitlines() if line.strip()]

a = clean(os.environ["VAULT_A"])
b = clean(os.environ["VAULT_B"])
zone = os.environ["ZONE_NAME"]
want_patterns = [os.environ["R1"], os.environ["R2"]]

# Remove ONLY exact 3-line [[routes]] stanzas for R1 and R2 (allowing pattern/zone_name in either order).
found = []
filtered = []
i = 0
while i < len(a):
    if i + 2 < len(a) and a[i] == "[[routes]]":
        pair = {a[i + 1], a[i + 2]}
        matched = None
        for p in want_patterns:
            if pair == {f"pattern = \"{p}\"", f"zone_name = \"{zone}\""}:
                matched = p
                break
        if matched is not None:
            found.append(matched)
            i += 3
            continue
    filtered.append(a[i])
    i += 1

if sorted(found) != sorted(want_patterns):
    sys.stderr.write(
        f"refused: live ref does not carry both expected T-573 routes (found={found}, expected={want_patterns})\n"
    )
    sys.exit(2)

# Verify neither target route remains in the new ref.
for p in want_patterns:
    if f"pattern = \"{p}\"" in b:
        sys.stderr.write(f"refused: new ref still carries {p}\n")
        sys.exit(2)

if filtered != b:
    sys.stderr.write("refused: vault wrangler.toml has trigger/route/cron/DO changes beyond the two T-573 /mcp* routes\n")
    sys.exit(2)

print(f"vault: only the two T-573 routes removed ({want_patterns[0]}, {want_patterns[1]}); {len(b)} other trigger lines unchanged")
print("identity: routes, domains, crons and DO migrations unchanged")
'
}

# Execute a short inner bash script under a single sealed `workers-routes-write` child key.
# Token arrives on fd $UNI_SEALED_FD and is NEVER passed in argv or printed.
with_routes_key() {
  local inner="$1"
  shift
  (cd "$SEALED_WORKDIR" && "$PY" -I "$SEALED" job-child "$ROUTES_KEY_TEMPLATE" -- bash -c "$inner" "$@")
}

cmd_delete() {
  local state_file="${1:?delete <state-file>}"
  mkdir -p "$(dirname "$state_file")"

  # Inner script runs with UNI_SEALED_FD holding the sealed `workers-routes-write` token.
  local inner='
set -euo pipefail
state_file="$0"
api_base="$1"
zone_id="${2:-}"
zone_name="$3"
expected_script="$4"
r1="$5"
r2="$6"
tries="$7"
retry_s="$8"

token="$(cat <&"$UNI_SEALED_FD")"
[ -n "$token" ] || { echo "cutover: sealed child key was empty" >&2; exit 1; }

cf_api() {
  local method="$1" url="$2" body="${3:-}"
  local attempt resp rc
  for attempt in $(seq 1 "$tries"); do
    if [ -n "$body" ]; then
      resp="$(printf "Authorization: Bearer %s\nContent-Type: application/json\n" "$token" \
        | curl -fsS --max-time 20 -X "$method" -H @- --data "$body" "$url" 2>/dev/null)" && rc=0 || rc=$?
    else
      resp="$(printf "Authorization: Bearer %s\n" "$token" \
        | curl -fsS --max-time 20 -X "$method" -H @- "$url" 2>/dev/null)" && rc=0 || rc=$?
    fi
    if [ "$rc" = 0 ] && [ -n "$resp" ]; then
      if printf "%s" "$resp" | python3 -I -c "import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get(\"success\") is True else 1)" 2>/dev/null; then
        printf "%s" "$resp"
        return 0
      fi
    fi
    echo "cutover: $method $url try $attempt/$tries failed (rc=$rc)" >&2
    [ "$attempt" -lt "$tries" ] && sleep "$retry_s"
  done
  return 1
}

if [ -z "$zone_id" ]; then
  zones_json="$(cf_api GET "${api_base}/zones?name=${zone_name}")"
  zone_id="$(printf "%s" "$zones_json" | python3 -I -c "
import json, sys
res = json.load(sys.stdin).get(\"result\") or []
exact = [z for z in res if z.get(\"name\") == sys.argv[1] and z.get(\"id\")]
if len(exact) != 1:
    sys.stderr.write(f\"cutover: expected 1 zone named {sys.argv[1]}, found {len(exact)}\n\")
    sys.exit(2)
print(exact[0][\"id\"])
" "$zone_name")"
fi

routes_json="$(cf_api GET "${api_base}/zones/${zone_id}/workers/routes")"

# Validate BOTH target routes exist, are unique, and point to parachute-vault-do BEFORE deleting anything.
targets="$(printf "%s" "$routes_json" | python3 -I -c "
import json, sys
routes = json.load(sys.stdin).get(\"result\") or []
want = [sys.argv[1], sys.argv[2]]
expected_script = sys.argv[3]
picked = []
for p in want:
    matches = [r for r in routes if r.get(\"pattern\") == p]
    if len(matches) != 1:
        sys.stderr.write(f\"cutover: refused: expected 1 route for {p}, found {len(matches)}\n\")
        sys.exit(2)
    r = matches[0]
    if r.get(\"script\") != expected_script:
        sys.stderr.write(f\"cutover: refused: route {p} points to {r.get('\''script'\'')!r}, expected {expected_script!r}\n\")
        sys.exit(2)
    if not r.get(\"id\"):
        sys.stderr.write(f\"cutover: refused: route {p} has no id\n\")
        sys.exit(2)
    picked.append((r[\"id\"], r[\"pattern\"], r[\"script\"]))
for rid, pat, scr in picked:
    print(f\"{rid}\t{pat}\t{scr}\")
" "$r1" "$r2" "$expected_script")"

# Delete one by one, recording each route BEFORE its DELETE: a delete Cloudflare commits but whose answer is lost
# still gets restored (restore skips a route that is still there).
rm -f "$state_file"
while IFS=$'\''\t'\'' read -r rid pat scr; do
  [ -n "$rid" ] || continue
  python3 -I -c "
import json, os, sys
path, zid, rid, pat, scr = sys.argv[1:6]
items = []
if os.path.exists(path) and os.path.getsize(path) > 0:
    with open(path, \"r\", encoding=\"utf-8\") as f:
        items = json.load(f)
items.append({\"zone_id\": zid, \"id\": rid, \"pattern\": pat, \"script\": scr})
tmp = path + \".tmp\"
with open(tmp, \"w\", encoding=\"utf-8\") as f:
    json.dump(items, f, indent=2)
    f.write(\"\n\")
os.replace(tmp, path)
" "$state_file" "$zone_id" "$rid" "$pat" "$scr"
  if ! cf_api DELETE "${api_base}/zones/${zone_id}/workers/routes/${rid}" > /dev/null; then
    # a delete Cloudflare committed whose answer was lost reads as failure on retry (404): ask the zone instead
    gone="$(cf_api GET "${api_base}/zones/${zone_id}/workers/routes" | python3 -I -c "
import json, sys
print(\"no\" if any(r.get(\"id\") == sys.argv[1] for r in json.load(sys.stdin).get(\"result\") or []) else \"yes\")
" "$rid")" || gone=no
    [ "$gone" = yes ] || { echo "cutover: delete of $pat (id=$rid) failed" >&2; exit 1; }
  fi
  echo "cutover: deleted route $pat (id=$rid, script=$scr)"
done <<< "$targets"
'

  with_routes_key "$inner" \
    "$state_file" "$CF_API_BASE" "${CF_ZONE_ID:-}" "$CF_ZONE_NAME" "$EXPECTED_SCRIPT" "$ROUTE_1" "$ROUTE_2" "$CUTOVER_TRIES" "$CUTOVER_RETRY_S"
}

cmd_restore() {
  local state_file="${1:?restore <state-file>}"
  if [ ! -s "$state_file" ]; then
    echo "cutover: no deleted routes recorded in $state_file; nothing to restore"
    return 0
  fi

  local inner='
set -euo pipefail
state_file="$0"
api_base="$1"
tries="$2"
retry_s="$3"

token="$(cat <&"$UNI_SEALED_FD")"
[ -n "$token" ] || { echo "cutover: sealed child key was empty" >&2; exit 1; }

cf_api() {
  local method="$1" url="$2" body="${3:-}"
  local attempt resp rc
  for attempt in $(seq 1 "$tries"); do
    if [ -n "$body" ]; then
      resp="$(printf "Authorization: Bearer %s\nContent-Type: application/json\n" "$token" \
        | curl -fsS --max-time 20 -X "$method" -H @- --data "$body" "$url" 2>/dev/null)" && rc=0 || rc=$?
    else
      resp="$(printf "Authorization: Bearer %s\n" "$token" \
        | curl -fsS --max-time 20 -X "$method" -H @- "$url" 2>/dev/null)" && rc=0 || rc=$?
    fi
    if [ "$rc" = 0 ] && [ -n "$resp" ]; then
      if printf "%s" "$resp" | python3 -I -c "import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get(\"success\") is True else 1)" 2>/dev/null; then
        printf "%s" "$resp"
        return 0
      fi
    fi
    echo "cutover: $method $url try $attempt/$tries failed (rc=$rc)" >&2
    [ "$attempt" -lt "$tries" ] && sleep "$retry_s"
  done
  return 1
}

rows="$(python3 -I -c "
import json, sys
items = json.load(open(sys.argv[1], \"r\", encoding=\"utf-8\"))
if not isinstance(items, list):
    sys.exit(2)
for it in items:
    print(f\"{it['\''zone_id'\'']}\t{it['\''pattern'\'']}\t{it['\''script'\'']}\")
" "$state_file")"

# Read current routes per zone so restore is idempotent.
last_zone=""
cur_json=""
while IFS=$'\''\t'\'' read -r zid pat scr; do
  [ -n "$zid" ] || continue
  if [ "$zid" != "$last_zone" ]; then
    cur_json="$(cf_api GET "${api_base}/zones/${zid}/workers/routes")"
    last_zone="$zid"
  fi
  already="$(printf "%s" "$cur_json" | python3 -I -c "
import json, sys
routes = json.load(sys.stdin).get(\"result\") or []
pat, scr = sys.argv[1], sys.argv[2]
print(\"yes\" if any(r.get(\"pattern\") == pat and r.get(\"script\") == scr for r in routes) else \"no\")
" "$pat" "$scr")"
  if [ "$already" = "yes" ]; then
    echo "cutover: route already present: $pat -> $scr"
    continue
  fi
  payload="$(python3 -I -c "import json,sys; print(json.dumps({\"pattern\": sys.argv[1], \"script\": sys.argv[2]}))" "$pat" "$scr")"
  cf_api POST "${api_base}/zones/${zid}/workers/routes" "$payload" > /dev/null
  echo "cutover: restored route $pat -> $scr"
done <<< "$rows"

# Verify every recorded route is present on its zone.
last_zone=""
cur_json=""
while IFS=$'\''\t'\'' read -r zid pat scr; do
  [ -n "$zid" ] || continue
  if [ "$zid" != "$last_zone" ]; then
    cur_json="$(cf_api GET "${api_base}/zones/${zid}/workers/routes")"
    last_zone="$zid"
  fi
  printf "%s" "$cur_json" | python3 -I -c "
import json, sys
routes = json.load(sys.stdin).get(\"result\") or []
pat, scr = sys.argv[1], sys.argv[2]
if not any(r.get(\"pattern\") == pat and r.get(\"script\") == scr for r in routes):
    sys.stderr.write(f\"cutover: verify failed: route {pat} -> {scr} missing after restore\n\")
    sys.exit(1)
" "$pat" "$scr"
done <<< "$rows"
'

  with_routes_key "$inner" "$state_file" "$CF_API_BASE" "$CUTOVER_TRIES" "$CUTOVER_RETRY_S"
}

cmd_run() {
  [ $# -eq 4 ] || usage
  CUTOVER_DROP_MCP_ROUTES=1 exec bash "$R/prod-job.sh" "$@"
}

case "${1:-}" in
  verify-diff) shift; cmd_verify_diff "$@" ;;
  delete)      shift; cmd_delete "$@" ;;
  restore)     shift; cmd_restore "$@" ;;
  run)         shift; cmd_run "$@" ;;
  *)           usage ;;
esac
