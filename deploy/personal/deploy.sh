#!/usr/bin/env bash
# deploy/personal/deploy.sh PROFILE [EVIDENCE_DIR] [--confirm-schema-upgrade] [--allow-format-1-export]: deploy the personal door (door/0.9) to the profile's own Cloudflare
# account: with your own wrangler sign-in (`wrangler login`, or CLOUDFLARE_API_TOKEN), or inside ONE sealed job
# (README.md; the card's templates: d1-write, r2-admin, workers-scripts-write), where each wrangler call gets its own
# short-lived child key through ./wr. Idempotent: run it again to upgrade in place.
#   1 refusals: the job's account is the profile's, never a Parachute account; the engine pin is 0.9; clean checkout
#   2 the workers.dev subdomain (asked of the account unless the profile names it); then schema-guard.sh: an upgrade
#     that moves the vaults' schema forward is one way, so it needs --confirm-schema-upgrade and exports every vault
#     into PRIVATE/pre-upgrade-exports/ first; a pre-format-2 export also needs --allow-format-1-export (schema-guard.sh)
#   3 R2 bucket <PREFIX>-vault (attachments and the nightly snapshots), created if missing
#   4 D1 <PREFIX>-identity, created if missing; render the two wrangler configs
#   5 vault worker; identity's D1 migrations; identity worker; its OPS_RUN_TOKEN (a random one, kept in PRIVATE)
#   6 both /health answer 200; with PUBLIC_DOMAIN, the name answers too: /health and /mcp (the account door) are identity's
# PRIVATE (default: <profile dir>/private, 0700) holds what must not be printed: the OPS token, and for a rehearsal
# profile (OWNER_PUBKEY=rehearsal) made-up owner and admin keys. Nothing secret is printed.
set -uo pipefail
CONFIRM_SCHEMA_UPGRADE=0; ALLOW_FORMAT_1_EXPORT=0; POS=()
for a in "$@"; do
  case "$a" in
    --confirm-schema-upgrade) CONFIRM_SCHEMA_UPGRADE=1 ;;
    --allow-format-1-export) ALLOW_FORMAT_1_EXPORT=1 ;;
    -*) echo "refused: unknown flag $a (--confirm-schema-upgrade, --allow-format-1-export)" >&2; exit 2 ;;
    *) POS+=("$a") ;;
  esac
done
set -- "${POS[@]}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
PROFILE="$(cd "$(dirname "${1:?profile}")" && pwd)/$(basename "$1")"
EVID="$(mkdir -p "${2:-$(dirname "$PROFILE")/evidence}" && cd "${2:-$(dirname "$PROFILE")/evidence}" && pwd)"
PRIVATE="${PRIVATE_DIR:-$(dirname "$PROFILE")/private}"
export PATH="$HOME/.bun/bin:$PATH" WR_LOG="$EVID/keys.log"
WR="$HERE/wr"
step() { echo "== $(date -u +%H:%M:%S) $*"; }
die() { echo "refused: $*" >&2; exit 2; }
fail() { echo "failed: $*" >&2; exit 1; }
# shellcheck disable=SC1090
. "$PROFILE"
: "${ACCOUNT_ID:?profile: ACCOUNT_ID}" "${PREFIX:?profile: PREFIX}" "${OWNER_PUBKEY:?profile: OWNER_PUBKEY}"

# A public name (PUBLIC_DOMAIN) is a Custom Domain, a DNS record on its zone: inside a sealed job every child key is
# then worker-app (Workers, D1, R2 on the account, DNS and routes on the job's one zone), so the card is one template (README.md).
# WR_TEMPLATE set by the caller wins.
[ -z "${PUBLIC_DOMAIN:-}" ] || export WR_TEMPLATE="${WR_TEMPLATE:-worker-app}"

# --- 1 refusals ---
ACCOUNT_ID="$(tr 'A-F' 'a-f' <<<"$ACCOUNT_ID")"
# Inside a sealed job its account must be the profile's; without one, wrangler runs as you are signed in, on the profile's.
if [ -n "${UNI_SEALED_ACCOUNT_ID:-}" ]; then
  [ "$(tr 'A-F' 'a-f' <<<"$UNI_SEALED_ACCOUNT_ID")" = "$ACCOUNT_ID" ] || die "the job's account is not the profile's ACCOUNT_ID"
else
  export CLOUDFLARE_ACCOUNT_ID="$ACCOUNT_ID"
fi
case "$ACCOUNT_ID" in
  d5d7c8646c3b69ce9f16bfd12ecbe98a|5b543fa4332a619203356ae1418af504) die "a Parachute Cloud account: the personal door never deploys there" ;;
esac
CORE_VERSION="$(. "$ROOT/scripts/core-source.env"; echo "$PARACHUTE_CORE_VERSION")"
case "$CORE_VERSION" in 0.9.*) ;; *) die "this checkout pins core $CORE_VERSION, not 0.9 (door/0.9 only)" ;; esac
[ -z "$(git -C "$ROOT" status --porcelain --untracked-files=no)" ] || die "the checkout has local changes"
[ -z "${WANT_SHA:-}" ] || [ "$(git -C "$ROOT" rev-parse HEAD)" = "$WANT_SHA" ] || die "the checkout is not $WANT_SHA"
# An upgrade pins later engine commits: the two checkouts an earlier deploy fetched beside the clone follow them.
(cd "$ROOT" && bash scripts/follow-pins.sh) || fail "moving the core or hub checkout to this version's pin"
(cd "$ROOT" && bash scripts/materialize-vault-core.sh >/dev/null && bash scripts/materialize-door-contract.sh >/dev/null) || die "the core or hub checkout is not the pin"
(cd "$ROOT" && bun install --frozen-lockfile >/dev/null 2>&1) || fail "bun install"
mkdir -p "$PRIVATE" && chmod 700 "$PRIVATE"

# Rehearsal keys: made up here, kept in PRIVATE, reused on a re-run.
if [ "$OWNER_PUBKEY" = rehearsal ]; then
  [ -s "$PRIVATE/owner.key" ] || bun "$HERE/nip98.ts" keygen "$PRIVATE/owner.key" >/dev/null
  [ -s "$PRIVATE/admin.key" ] || bun "$HERE/nip98.ts" keygen "$PRIVATE/admin.key" >/dev/null
  OWNER_PUBKEY="$(bun "$HERE/nip98.ts" pubkey "$PRIVATE/owner.key")"
  ADMIN_PUBKEYS="$(bun "$HERE/nip98.ts" pubkey "$PRIVATE/admin.key")"
fi
[ -s "$PRIVATE/ops-run-token" ] || (umask 077; head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$PRIVATE/ops-run-token")
RENDER_PROFILE="$(mktemp)"; trap 'rm -f "$RENDER_PROFILE"' EXIT
{ cat "$PROFILE"; printf 'OWNER_PUBKEY=%q\nADMIN_PUBKEYS=%q\n' "$OWNER_PUBKEY" "${ADMIN_PUBKEYS:-}"; } > "$RENDER_PROFILE"

# --- 2 workers.dev subdomain ---
SUB="${WORKERS_SUBDOMAIN:-}"
if [ -z "$SUB" ]; then
  SUB="$("$WR" --api workers/subdomain 2>/dev/null | bun -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).result?.subdomain??"")}catch{}})')"
fi
[ -n "$SUB" ] || fail "the account has no workers.dev subdomain (or it couldn't be read); set WORKERS_SUBDOMAIN"
step "account ok; workers.dev subdomain $SUB; core $CORE_VERSION; cloud $(git -C "$ROOT" rev-parse --short HEAD)"

# The vault schema this engine runs, and what the deployed vault worker runs: a one-way upgrade needs a yes and an
# export of every vault first (schema-guard.sh). A fresh install passes untouched.
CORE_DIR="$(. "$ROOT/scripts/core-source.env"; echo "${PARACHUTE_CORE_REPO:-$ROOT/../parachute-core}/${CORE_ENGINE_DIR:-packages/vault/core}")"
SCHEMA="$(sed -n 's/^export const SCHEMA_VERSION = \([0-9][0-9]*\);.*/\1/p' "$CORE_DIR/src/schema.ts" 2>/dev/null | head -1)"
[ -n "$SCHEMA" ] || die "can't read the engine's SCHEMA_VERSION ($CORE_DIR/src/schema.ts)"
CONFIRM_SCHEMA_UPGRADE="$CONFIRM_SCHEMA_UPGRADE" ALLOW_FORMAT_1_EXPORT="$ALLOW_FORMAT_1_EXPORT" \
  bash "$HERE/schema-guard.sh" "https://$PREFIX-identity.$SUB.workers.dev" "https://$PREFIX-vault.$SUB.workers.dev" "$SCHEMA" "$PRIVATE" \
  || exit 2

# --- 3 R2 bucket ---
out="$("$WR" r2 bucket create "$PREFIX-vault" 2>&1)" || grep -qi "already exists" <<<"$out" || { grep -vi token <<<"$out" | tail -5; fail "r2 bucket create"; }
step "R2 bucket $PREFIX-vault ready"

# --- 4 D1 + render ---
cd "$ROOT/workers/identity"
db_id() { "$WR" d1 list --json 2>/dev/null | bun -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const x=JSON.parse(s).find(d=>d.name===process.argv[1]);process.stdout.write(x?x.uuid:"")}catch{}})' "$PREFIX-identity"; }
ID="$(db_id)"
if [ -z "$ID" ]; then "$WR" d1 create "$PREFIX-identity" >/dev/null 2>&1 || true; ID="$(db_id)"; fi
[ -n "$ID" ] || fail "no D1 id for $PREFIX-identity"
bash "$HERE/render.sh" "$RENDER_PROFILE" "$ID" "$SUB" || fail "render"
step "D1 $PREFIX-identity ($ID)"

# --- 5 deploy ---
# With PUBLIC_DOMAIN the identity deploy also writes the name's Custom Domain. Wrangler, run without a terminal,
# replaces a DNS record already on the name: back that record up first (the T-335 card's job does).
run() { local o; o="$("$WR" "$@" 2>&1)"; local rc=$?; grep -vi token <<<"$o" | grep -E "workers.dev|Current Version ID|Uploaded|applied|No migrations|Success|✅|ERROR|✘" | cut -c1-160; return $rc; }
cd "$ROOT/workers/vault"
run deploy -c wrangler.personal.gen.toml --x-provision=false || fail "vault deploy"
cd "$ROOT/workers/identity"
run d1 migrations apply "$PREFIX-identity" --remote -c wrangler.personal.gen.toml || fail "identity D1 migrations"
run deploy -c wrangler.personal.gen.toml --x-provision=false || fail "identity deploy"
WR_STDIN_FILE="$PRIVATE/ops-run-token" "$WR" secret put OPS_RUN_TOKEN -c wrangler.personal.gen.toml >/dev/null 2>&1 || fail "OPS_RUN_TOKEN"
step "deployed"

# --- 6 health ---
ID_ORIGIN="https://$PREFIX-identity.$SUB.workers.dev"
V_ORIGIN="https://$PREFIX-vault.$SUB.workers.dev"
end=$(( $(date +%s) + 120 ))   # at most 120 s, never starting a round (two 10 s curls) it can't finish
while :; do
  a="$(curl -s -m 10 -o /dev/null -w '%{http_code}' "$ID_ORIGIN/health")"; b="$(curl -s -m 10 -o /dev/null -w '%{http_code}' "$V_ORIGIN/health")"
  [ "$a" = 200 ] && [ "$b" = 200 ] && break
  [ $(( $(date +%s) + 24 )) -le "$end" ] || break; sleep 4
done
printf 'IDENTITY=%s\nVAULT=%s\nPREFIX=%s\nD1_ID=%s\nCLOUD_SHA=%s\nPUBLIC=%s\n' "$ID_ORIGIN" "$V_ORIGIN" "$PREFIX" "$ID" "$(git -C "$ROOT" rev-parse HEAD)" \
  "${PUBLIC_DOMAIN:+https://$PUBLIC_DOMAIN}" > "$EVID/deployed.env"
[ "$a" = 200 ] && [ "$b" = 200 ] || fail "health: identity $a, vault $b"
step "health: identity 200, vault 200 ($ID_ORIGIN, $V_ORIGIN)"
# The public name: its certificate can take a minute or two. /health there is the identity's (the Custom Domain), and so
# is /mcp (the account door, T-573; a single vault's token goes on to the vault worker), whose 401 names the name's own
# discovery document.
if [ -n "${PUBLIC_DOMAIN:-}" ]; then
  # At most PUBLIC_WAIT_S (150 s): the card's key window must still hold a rollback after this.
  P="https://$PUBLIC_DOMAIN"; want="resource_metadata=\"$P/.well-known/oauth-protected-resource/mcp\""
  end=$(( $(date +%s) + ${PUBLIC_WAIT_S:-150} ))
  while :; do
    h="$(curl -s -m 5 "$P/health")"; m="$(curl -s -m 5 -o /dev/null -D - -X POST "$P/mcp" | tr -d '\r' | grep -i '^www-authenticate:')"
    [[ "$h" == *'"service":"identity"'* && "$m" == *"$want"* ]] && break
    [ $(( $(date +%s) + 14 )) -le "$end" ] || break; sleep 4   # another round (4 s + two 5 s curls) must end in time
  done
  [[ "$h" == *'"service":"identity"'* ]] || fail "public name: $P/health is not the identity worker's"
  [[ "$m" == *"$want"* ]] || fail "public name: $P/mcp does not challenge with the name's own document"
  step "public name: $P/health and $P/mcp (the account door) answer"
fi
