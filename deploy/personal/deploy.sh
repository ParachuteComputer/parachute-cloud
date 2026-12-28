#!/usr/bin/env bash
# deploy/personal/deploy.sh PROFILE [EVIDENCE_DIR] [--confirm-schema-upgrade] [--allow-format-1-export] [--dry-run]: deploy the personal door (door/0.9) to the profile's own Cloudflare
# account: with your own wrangler sign-in (`wrangler login`, or CLOUDFLARE_API_TOKEN), or inside ONE sealed job
# (README.md; the card's templates: d1-write, r2-admin, workers-scripts-write), where each wrangler call gets its own
# short-lived child key through ./wr. Idempotent: run it again to upgrade in place.
#   --dry-run: validate prerequisites, render configs into a temp dir, check bash syntax and TOML, print the planned
#     actions (including the PUBLIC_DOMAIN DNS warning), and exit 0 without calling wrangler or the network.
#   1 refusals: the job's account is the profile's, never a Parachute account; the engine pin is 0.9; clean checkout
#   2 the workers.dev subdomain (asked of the account unless the profile names it); a trial render, which refuses a bad
#     profile value before anything is made; then schema-guard.sh: an upgrade
#     that moves the vaults' schema forward is one way, so it needs --confirm-schema-upgrade and exports every vault
#     into PRIVATE/pre-upgrade-exports/ first; a pre-format-2 export also needs --allow-format-1-export (schema-guard.sh)
#   3 R2 bucket <PREFIX>-vault (attachments and the nightly snapshots), created if missing
#   4 D1 <PREFIX>-identity, created if missing; render the two wrangler configs
#   5 vault worker; identity's D1 migrations; identity worker; its OPS_RUN_TOKEN (a random one, kept in PRIVATE)
#   6 both /health answer 200; with PUBLIC_DOMAIN, the name answers too: /health and /mcp (the account door) are identity's
# PRIVATE (default: <profile dir>/private, 0700) holds what must not be printed: the OPS token, and for a rehearsal
# profile (OWNER_PUBKEY=rehearsal) made-up owner and admin keys. Nothing secret is printed.
set -uo pipefail
CONFIRM_SCHEMA_UPGRADE=0; ALLOW_FORMAT_1_EXPORT=0; DRY_RUN=0; POS=()
for a in "$@"; do
  case "$a" in
    --confirm-schema-upgrade) CONFIRM_SCHEMA_UPGRADE=1 ;;
    --allow-format-1-export) ALLOW_FORMAT_1_EXPORT=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -*) echo "refused: unknown flag $a (--confirm-schema-upgrade, --allow-format-1-export, --dry-run)" >&2; exit 2 ;;
    *) POS+=("$a") ;;
  esac
done
if [ "${#POS[@]}" -gt 0 ]; then set -- "${POS[@]}"; else set --; fi
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
PROFILE_ARG="${1:?profile}"
PROFILE_DIR="$(cd "$(dirname "$PROFILE_ARG")" && pwd)" || { echo "refused: profile directory not found: $PROFILE_ARG" >&2; exit 2; }
PROFILE="$PROFILE_DIR/$(basename "$PROFILE_ARG")"
PRIVATE="${PRIVATE_DIR:-$(dirname "$PROFILE")/private}"
export PATH="$HOME/.bun/bin:$PATH"
WR="$HERE/wr"
step() { echo "== $(date -u +%H:%M:%S) $*"; }
die() { echo "refused: $*" >&2; exit 2; }
fail() { echo "failed: $*" >&2; exit 1; }
show_tail() { [ -s "$1" ] && grep -vi token "$1" | tail -n 20 >&2; return 0; }

command -v python3 >/dev/null 2>&1 || die "python3 is required (used by schema-guard.sh and deploy helpers); install it and re-run"
command -v bun >/dev/null 2>&1 || die "bun is required; install Bun 1.4+ and re-run"
command -v git >/dev/null 2>&1 || die "git is required; install it and re-run"
command -v curl >/dev/null 2>&1 || die "curl is required; install it and re-run"

. "$HERE/profile.sh"; load_profile "$PROFILE"
: "${ACCOUNT_ID:?profile: ACCOUNT_ID}" "${PREFIX:?profile: PREFIX}" "${OWNER_PUBKEY:?profile: OWNER_PUBKEY}"
[ -z "${PUBLIC_DOMAIN:-}" ] || PUBLIC_DOMAIN="$(LC_ALL=C tr 'A-Z' 'a-z' <<<"$PUBLIC_DOMAIN")"

# A public name (PUBLIC_DOMAIN) is a Custom Domain, a DNS record on its zone: inside a sealed job every child key is
# then worker-app (Workers, D1, R2 on the account, DNS and routes on the job's one zone), so the card is one template (README.md).
# WR_TEMPLATE set by the caller wins.
[ -z "${PUBLIC_DOMAIN:-}" ] || export WR_TEMPLATE="${WR_TEMPLATE:-worker-app}"

# --- 1 refusals ---
ACCOUNT_ID="$(LC_ALL=C tr 'A-F' 'a-f' <<<"$ACCOUNT_ID")"
# Inside a sealed job its account must be the profile's; without one, wrangler runs as you are signed in, on the profile's.
if [ -n "${UNI_SEALED_ACCOUNT_ID:-}" ]; then
  [ "$(LC_ALL=C tr 'A-F' 'a-f' <<<"$UNI_SEALED_ACCOUNT_ID")" = "$ACCOUNT_ID" ] || die "the job's account is not the profile's ACCOUNT_ID"
else
  export CLOUDFLARE_ACCOUNT_ID="$ACCOUNT_ID"
fi
case "$ACCOUNT_ID" in
  d5d7c8646c3b69ce9f16bfd12ecbe98a|5b543fa4332a619203356ae1418af504) die "a Parachute Cloud account: the personal door never deploys there" ;;
esac
CORE_VERSION="$(. "$ROOT/scripts/core-source.env"; echo "$PARACHUTE_CORE_VERSION")"
case "$CORE_VERSION" in 0.9.*) ;; *) die "this checkout pins core $CORE_VERSION, not 0.9 (door/0.9 only)" ;; esac
CLOUD_SHA="$(git -C "$ROOT" rev-parse HEAD)"
CLOUD_SHORT="$(git -C "$ROOT" rev-parse --short HEAD)"
[ -z "${WANT_SHA:-}" ] || [ "$CLOUD_SHA" = "$WANT_SHA" ] || die "the checkout is not $WANT_SHA"

# The profile render.sh reads: the operator's, then the keys as this run resolved them (rehearsal keys are made here)
# and PUBLIC_DOMAIN lowercased. Single-quoted, so a quoted list ("a, b") stays one quoted value that load_profile takes.
sq() { printf "'%s'" "${1//\'/\'\\\'\'}"; }
write_render_profile() {
  (umask 077; { cat "$PROFILE"; printf '\nOWNER_PUBKEY=%s\nADMIN_PUBKEYS=%s\n' "$(sq "$OWNER_PUBKEY")" "$(sq "${ADMIN_PUBKEYS:-}")"
    [ -z "${PUBLIC_DOMAIN:-}" ] || printf 'PUBLIC_DOMAIN=%s\n' "$(sq "$PUBLIC_DOMAIN")"; } > "$RENDER_PROFILE")
}
RENDER_PROFILE="$(umask 077; mktemp)"
DRY_OUT=""
TMP_ERR=""
trap 'rm -f "$RENDER_PROFILE" ${TMP_ERR:+"$TMP_ERR"}; [ -z "$DRY_OUT" ] || rm -rf "$DRY_OUT"' EXIT
# render.sh holds every check on the profile's values: rendering into a temp dir, before there is a database, is the check.
D1_PLACEHOLDER="00000000-0000-0000-0000-000000000000"
render_to_temp() { DRY_OUT="$(umask 077; mktemp -d)" && bash "$HERE/render.sh" --out-dir "$DRY_OUT" "$RENDER_PROFILE" "$D1_PLACEHOLDER" "$1"; }

if [ "$DRY_RUN" = 1 ]; then
  DIRTY_NOTE=""
  [ -z "$(git -C "$ROOT" status --porcelain --untracked-files=no)" ] || DIRTY_NOTE=" (note: checkout has uncommitted changes; a real deploy refuses)"
  if [ "$OWNER_PUBKEY" = rehearsal ]; then
    OWNER_PUBKEY="$(printf '0%.0s' {1..64})"
    ADMIN_PUBKEYS="$(printf '1%.0s' {1..64})"
  fi
  write_render_profile
  SUB="${WORKERS_SUBDOMAIN:-}"
  SUB_NOTE=""
  if [ -z "$SUB" ]; then
    SUB="dry-run-subdomain"
    SUB_NOTE=" (placeholder; real deploy looks up workers/subdomain via Cloudflare API)"
  fi
  for shf in "$HERE"/*.sh; do
    bash -n "$shf" || fail "bash -n failed for $shf"
  done
  render_to_temp "$SUB" || fail "render"
  bun -e '
    import { readFileSync } from "node:fs";
    for (const p of process.argv.slice(1)) Bun.TOML.parse(readFileSync(p, "utf8"));
  ' "$DRY_OUT/workers/vault/wrangler.personal.gen.toml" "$DRY_OUT/workers/identity/wrangler.personal.gen.toml" || fail "rendered TOML sanity check"
  CORE_DIR="$(. "$ROOT/scripts/core-source.env"; echo "${PARACHUTE_CORE_REPO:-$ROOT/../parachute-core}/${CORE_ENGINE_DIR:-packages/vault/core}")"
  SCHEMA="$(sed -n 's/^export const SCHEMA_VERSION = \([0-9][0-9]*\);.*/\1/p' "$CORE_DIR/src/schema.ts" 2>/dev/null | head -1)"
  echo "dry-run plan (core $CORE_VERSION, cloud $CLOUD_SHORT)$DIRTY_NOTE:"
  echo "  account:   $ACCOUNT_ID"
  echo "  prefix:    $PREFIX"
  echo "  subdomain: $SUB$SUB_NOTE"
  echo "  voice:     ${VOICE:-off}"
  echo "  plan:      ${OWNER_PLAN:-power}"
  echo "  identity:  https://$PREFIX-identity.$SUB.workers.dev"
  echo "  vault:     https://$PREFIX-vault.$SUB.workers.dev"
  CORE_HEAD="$(git -C "$CORE_DIR" rev-parse HEAD 2>/dev/null || true)"
  CORE_PIN="$(. "$ROOT/scripts/core-source.env"; echo "$PARACHUTE_CORE_REF")"
  if [ -n "$SCHEMA" ] && [ "$CORE_HEAD" = "$CORE_PIN" ]; then echo "  schema:    target $SCHEMA"
  elif [ -n "$SCHEMA" ]; then echo "  schema:    unknown: the core checkout beside this one is not at the pin (it says $SCHEMA; a real deploy moves a checkout it fetched itself to the pin, and refuses any other)"
  else echo "  schema:    not materialized yet (would fetch/check core checkout)"; fi
  [ -z "${PUBLIC_DOMAIN:-}" ] || echo "  public:    https://$PUBLIC_DOMAIN (WR_TEMPLATE=${WR_TEMPLATE})"
  echo "  steps:"
  echo "    1. follow engine pins (scripts/follow-pins.sh), materialize vault-core & door-contract, bun install --frozen-lockfile"
  echo "    2. verify workers.dev subdomain; run schema-guard.sh against deployed vault worker (if any)"
  echo "    3. create/verify R2 bucket $PREFIX-vault"
  echo "    4. create/verify D1 database $PREFIX-identity; render workers/{vault,identity}/wrangler.personal.gen.toml"
  echo "    5. deploy $PREFIX-vault; apply D1 migrations for $PREFIX-identity; deploy $PREFIX-identity; set OPS_RUN_TOKEN secret"
  echo "    6. verify /health on identity and vault${PUBLIC_DOMAIN:+; verify https://$PUBLIC_DOMAIN/health and /mcp}"
  if [ -n "${PUBLIC_DOMAIN:-}" ]; then
    cat <<EOF
  WARNING (PUBLIC_DOMAIN=$PUBLIC_DOMAIN):
    Cloudflare Custom Domain attachment on $PREFIX-identity replaces any existing DNS record on $PUBLIC_DOMAIN.
    Back up any existing DNS record first. Detaching later requires explicitly removing the Custom Domain in
    Cloudflare (DELETE /accounts/$ACCOUNT_ID/workers/domains/<domain id> or dashboard) before redeploying without PUBLIC_DOMAIN.
EOF
  fi
  echo "dry-run complete: no wrangler calls, no network calls, no repo files written."
  exit 0
fi

[ -z "$(git -C "$ROOT" status --porcelain --untracked-files=no)" ] || die "the checkout has local changes"
EVID="$(mkdir -p "${2:-$(dirname "$PROFILE")/evidence}" && cd "${2:-$(dirname "$PROFILE")/evidence}" && pwd)"
export WR_LOG="$EVID/keys.log"

# An upgrade pins later engine commits: the two checkouts an earlier deploy fetched beside the clone follow them.
(cd "$ROOT" && bash scripts/follow-pins.sh) || fail "moving the core or hub checkout to this version's pin"
(cd "$ROOT" && bash scripts/materialize-vault-core.sh >/dev/null && bash scripts/materialize-door-contract.sh >/dev/null) || die "the core or hub checkout is not the pin"
TMP_ERR="$(umask 077; mktemp)"
if ! (cd "$ROOT" && bun install --frozen-lockfile >"$TMP_ERR" 2>&1); then
  show_tail "$TMP_ERR"
  fail "bun install"
fi
mkdir -p "$PRIVATE" && chmod 700 "$PRIVATE"

# Rehearsal keys: made up here, kept in PRIVATE, reused on a re-run.
if [ "$OWNER_PUBKEY" = rehearsal ]; then
  if [ ! -s "$PRIVATE/owner.key" ]; then
    bun "$HERE/nip98.ts" keygen "$PRIVATE/owner.key" >/dev/null 2>"$TMP_ERR" || { show_tail "$TMP_ERR"; fail "nip98.ts keygen (owner)"; }
  fi
  if [ ! -s "$PRIVATE/admin.key" ]; then
    bun "$HERE/nip98.ts" keygen "$PRIVATE/admin.key" >/dev/null 2>"$TMP_ERR" || { show_tail "$TMP_ERR"; fail "nip98.ts keygen (admin)"; }
  fi
  OWNER_PUBKEY="$(bun "$HERE/nip98.ts" pubkey "$PRIVATE/owner.key" 2>"$TMP_ERR")" || { show_tail "$TMP_ERR"; fail "nip98.ts pubkey (owner)"; }
  ADMIN_PUBKEYS="$(bun "$HERE/nip98.ts" pubkey "$PRIVATE/admin.key" 2>"$TMP_ERR")" || { show_tail "$TMP_ERR"; fail "nip98.ts pubkey (admin)"; }
  [ -n "$OWNER_PUBKEY" ] || fail "nip98.ts pubkey (owner) returned empty output"
  [ -n "$ADMIN_PUBKEYS" ] || fail "nip98.ts pubkey (admin) returned empty output"
fi
[ -s "$PRIVATE/ops-run-token" ] || (umask 077; head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$PRIVATE/ops-run-token")
write_render_profile

# --- 2 workers.dev subdomain ---
SUB="${WORKERS_SUBDOMAIN:-}"
if [ -z "$SUB" ]; then
  sub_json="$("$WR" --api workers/subdomain 2>"$TMP_ERR")"
  sub_rc=$?
  if [ "$sub_rc" != 0 ]; then show_tail "$TMP_ERR"; fi
  SUB="$(printf '%s' "$sub_json" | bun -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).result?.subdomain??"")}catch{}})')"
fi
[ -n "$SUB" ] || fail "the account has no workers.dev subdomain (or it couldn't be read); set WORKERS_SUBDOMAIN"
# A bad value stops here, before anything is made at Cloudflare (the subdomain is needed: TRUSTED_ISSUERS can't name this door).
render_to_temp "$SUB" >/dev/null || exit 2
step "account ok; workers.dev subdomain $SUB; core $CORE_VERSION; cloud $CLOUD_SHORT"

# The vault schema this engine runs, and what the deployed vault worker runs: a one-way upgrade needs a yes and an
# export of every vault first (schema-guard.sh). A fresh install passes untouched.
CORE_DIR="$(. "$ROOT/scripts/core-source.env"; echo "${PARACHUTE_CORE_REPO:-$ROOT/../parachute-core}/${CORE_ENGINE_DIR:-packages/vault/core}")"
SCHEMA="$(sed -n 's/^export const SCHEMA_VERSION = \([0-9][0-9]*\);.*/\1/p' "$CORE_DIR/src/schema.ts" 2>/dev/null | head -1)"
[ -n "$SCHEMA" ] || die "can't read the engine's SCHEMA_VERSION ($CORE_DIR/src/schema.ts)"
CONFIRM_SCHEMA_UPGRADE="$CONFIRM_SCHEMA_UPGRADE" ALLOW_FORMAT_1_EXPORT="$ALLOW_FORMAT_1_EXPORT" \
  bash "$HERE/schema-guard.sh" "https://$PREFIX-identity.$SUB.workers.dev" "https://$PREFIX-vault.$SUB.workers.dev" "$SCHEMA" "$PRIVATE" \
  || exit 2

# --- 3 R2 bucket ---
out="$("$WR" r2 bucket create "$PREFIX-vault" 2>&1)" || grep -qi "already exists" <<<"$out" || { grep -vi token <<<"$out" | tail -n 20 >&2; fail "r2 bucket create"; }
step "R2 bucket $PREFIX-vault ready"

# --- 4 D1 + render ---
cd "$ROOT/workers/identity"
db_id() {
  local raw rc
  raw="$("$WR" d1 list --json 2>"$TMP_ERR")"
  rc=$?
  [ "$rc" = 0 ] || show_tail "$TMP_ERR"
  printf '%s' "$raw" | bun -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const x=JSON.parse(s).find(d=>d.name===process.argv[1]);process.stdout.write(x?x.uuid:"")}catch{}})' "$PREFIX-identity"
}
ID="$(db_id)"
if [ -z "$ID" ]; then
  if ! "$WR" d1 create "$PREFIX-identity" >"$TMP_ERR" 2>&1; then
    show_tail "$TMP_ERR"
  fi
  ID="$(db_id)"
fi
[ -n "$ID" ] || fail "no D1 id for $PREFIX-identity"
bash "$HERE/render.sh" "$RENDER_PROFILE" "$ID" "$SUB" || fail "render"
step "D1 $PREFIX-identity ($ID)"

# --- 5 deploy ---
# With PUBLIC_DOMAIN the identity deploy also writes the name's Custom Domain. Wrangler, run without a terminal,
# replaces a DNS record already on the name: back that record up first (the T-335 card's job does).
run() {
  local o rc
  o="$("$WR" "$@" 2>&1)"; rc=$?
  grep -vi token <<<"$o" | grep -E "workers.dev|Current Version ID|Uploaded|applied|No migrations|Success|✅|ERROR|✘" | cut -c1-160
  if [ "$rc" != 0 ]; then
    grep -vi token <<<"$o" | tail -n 20 >&2
  fi
  return $rc
}
cd "$ROOT/workers/vault"
run deploy -c wrangler.personal.gen.toml --x-provision=false || fail "vault deploy"
cd "$ROOT/workers/identity"
run d1 migrations apply "$PREFIX-identity" --remote -c wrangler.personal.gen.toml || fail "identity D1 migrations"
run deploy -c wrangler.personal.gen.toml --x-provision=false || fail "identity deploy"
if ! WR_STDIN_FILE="$PRIVATE/ops-run-token" "$WR" secret put OPS_RUN_TOKEN -c wrangler.personal.gen.toml >"$TMP_ERR" 2>&1; then
  show_tail "$TMP_ERR"
  fail "OPS_RUN_TOKEN"
fi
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
printf 'IDENTITY=%s\nVAULT=%s\nPREFIX=%s\nD1_ID=%s\nCLOUD_SHA=%s\nPUBLIC=%s\n' "$ID_ORIGIN" "$V_ORIGIN" "$PREFIX" "$ID" "$CLOUD_SHA" \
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
