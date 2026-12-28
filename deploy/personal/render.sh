#!/usr/bin/env bash
# deploy/personal/render.sh [--out-dir DIR] PROFILE D1_ID SUBDOMAIN: write workers/{vault,identity}/wrangler.personal.gen.toml
# from the templates and a profile (README.md). With --out-dir DIR, writes under DIR/workers/{vault,identity}/ instead
# of this repo (for tests and dry-runs). Pure text, no network, no key. Refuses a prefix that could name a Parachute
# Cloud or Arcade worker, and a key that is neither 64 hex nor npub.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
OUT_DIR=""
POS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --out-dir)
      [ $# -ge 2 ] && [ -n "$2" ] || { echo "refused: --out-dir requires a directory" >&2; exit 2; }
      OUT_DIR="$2"; shift 2 ;;
    --out-dir=*)
      OUT_DIR="${1#--out-dir=}"
      [ -n "$OUT_DIR" ] || { echo "refused: --out-dir requires a directory" >&2; exit 2; }
      shift ;;
    -*)
      echo "refused: unknown flag $1 (usage: render.sh [--out-dir DIR] PROFILE D1_ID SUBDOMAIN)" >&2; exit 2 ;;
    *)
      POS+=("$1"); shift ;;
  esac
done
if [ "${#POS[@]}" -gt 0 ]; then set -- "${POS[@]}"; else set --; fi
PROFILE="${1:?profile}"; D1_ID="${2:?d1 id}"; SUB="${3:?workers.dev subdomain}"
[[ "$PROFILE" == */* ]] || PROFILE="./$PROFILE"
. "$HERE/profile.sh"; load_profile "$PROFILE"
: "${PREFIX:?}" "${OWNER_PUBKEY:?}"
if [ "${#PREFIX}" -lt 4 ] || [ "${#PREFIX}" -gt 42 ]; then
  echo "refused: PREFIX must be 4-42 characters (got ${#PREFIX}: $PREFIX)" >&2; exit 2
fi
[[ "$PREFIX" =~ ^[a-z][a-z0-9-]{2,40}[a-z0-9]$ ]] || { echo "refused: PREFIX must be 4-42 chars, lowercase letters, digits and -, starting with a letter and ending with a letter or digit (got: $PREFIX)" >&2; exit 2; }
case "$PREFIX" in parachute|parachute-*|arcade-parachute*|*-staging) echo "refused: PREFIX $PREFIX could name a Parachute Cloud or Arcade worker" >&2; exit 2 ;; esac
[[ "$SUB" =~ ^[a-z0-9][a-z0-9-]*$ ]] || { echo "refused: bad workers.dev subdomain" >&2; exit 2; }
[[ "$D1_ID" =~ ^[0-9a-f-]{36}$ ]] || { echo "refused: bad D1 id" >&2; exit 2; }
key_ok() { [[ "$1" =~ ^[0-9a-f]{64}$ || "$1" =~ ^npub1[02-9ac-hj-np-z]{58}$ ]]; }
key_ok "$OWNER_PUBKEY" || { echo "refused: OWNER_PUBKEY is not 64 hex or an npub" >&2; exit 2; }
ADMIN_RAW="${ADMIN_PUBKEYS:-}"
if [ -n "$ADMIN_RAW" ]; then
  set -f
  for k in ${ADMIN_RAW//,/ }; do
    key_ok "$k" || { set +f; echo "refused: an ADMIN_PUBKEYS entry is not 64 hex or an npub" >&2; exit 2; }
  done
  set +f
fi
# One public name (optional, T-335): PUBLIC_DOMAIN, a host on a zone of the same account. The identity worker takes it
# as a Custom Domain; since #428 that worker hands /vault/* and its discovery documents to the vault worker over
# VAULT_SERVICE, and answers /mcp itself (the account door, T-573; a single vault's token goes on over the same
# binding), so the whole door answers on the name with no zone route. The issuer stays the workers.dev identity
# (sign-in and consent happen there, as Cloud's happen at cloud. while people connect at my.), so every token, key and
# connection made before keeps working at both names. The name is added to the bound origins and becomes the address
# the door gives out (VAULT_PUBLIC_ORIGIN). test-bun/personal-public-domain.test.ts pins this.
[ -z "${VAULT_DOMAIN:-}${IDENTITY_DOMAIN:-}${PUBLIC_ZONE:-}" ] || { echo "refused: VAULT_DOMAIN, IDENTITY_DOMAIN and PUBLIC_ZONE are replaced by PUBLIC_DOMAIN (one name, on the identity worker)" >&2; exit 2; }
PD="${PUBLIC_DOMAIN:-}"
if [ -n "$PD" ]; then
  PD="$(LC_ALL=C tr 'A-Z' 'a-z' <<<"$PD")"
  case "$PD" in
    *://*) echo "refused: PUBLIC_DOMAIN must be a plain host name without a scheme (no http:// or https://)" >&2; exit 2 ;;
    */*|*\?*|*#*) echo "refused: PUBLIC_DOMAIN must be a plain host name without a path, query, or fragment" >&2; exit 2 ;;
    *:*) echo "refused: PUBLIC_DOMAIN must be a plain host name without a port" >&2; exit 2 ;;
  esac
  [[ "$PD" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] || { echo "refused: PUBLIC_DOMAIN must be a plain host name (lowercase letters, digits, dots, and -)" >&2; exit 2; }
  case "$PD" in *.workers.dev|parachute.computer|*.parachute.computer) echo "refused: PUBLIC_DOMAIN must be the owner's own name" >&2; exit 2 ;; esac
fi
VAULT_HOST="$PREFIX-vault.$SUB.workers.dev"
ID_ORIGIN="https://$PREFIX-identity.$SUB.workers.dev"
# Let people sign in with Parachute Cloud (optional, T-476): TRUSTED_ISSUERS, the doors whose word this one takes for
# who an invited address is (workers/identity door-statements.ts). Each is a plain https origin; never this door itself.
TRUSTED='# no TRUSTED_ISSUERS: this door takes the word of no other door; an invite is passed on as a link and a code'
if [ -n "${TRUSTED_ISSUERS:-}" ]; then
  TRUSTED_LIST=()
  set -f
  for t in ${TRUSTED_ISSUERS//,/ }; do
    [[ "$t" =~ ^https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] || { set +f; echo "refused: a TRUSTED_ISSUERS entry is not a plain https origin (https://cloud.parachute.computer)" >&2; exit 2; }
    [ "$t" = "$ID_ORIGIN" ] && { set +f; echo "refused: TRUSTED_ISSUERS cannot include this door's own origin ($ID_ORIGIN)" >&2; exit 2; }
    [ "$t" = "https://$VAULT_HOST" ] && { set +f; echo "refused: TRUSTED_ISSUERS cannot include this door's own vault origin (https://$VAULT_HOST)" >&2; exit 2; }
    [ -n "$PD" ] && [ "$t" = "https://$PD" ] && { set +f; echo "refused: TRUSTED_ISSUERS cannot include this door's PUBLIC_DOMAIN (https://$PD)" >&2; exit 2; }
    TRUSTED_LIST+=("$t")
  done
  set +f
  if [ "${#TRUSTED_LIST[@]}" -gt 0 ]; then
    TRUSTED="TRUSTED_ISSUERS = \"${TRUSTED_LIST[*]}\""
  fi
fi
PLAN="${OWNER_PLAN:-power}"; case "$PLAN" in entry|standard|plus|power) ;; *) echo "refused: OWNER_PLAN" >&2; exit 2 ;; esac
# Voice transcription (T-701 P1/P2): off (default, Free plan safe) | workers-ai ([ai] + [limits], Workers Paid plan) | http (external TRANSCRIPTION_URL, Free plan safe).
VOICE="${VOICE:-off}"
case "$VOICE" in
  off)
    VOICE_VARS=$'# VOICE=off: no transcription engine bound (Free plan safe)\nTRANSCRIPTION_ENGINE = "off"'
    VOICE_BLOCKS='# VOICE=off: no [ai] binding and no [limits]'
    ;;
  workers-ai)
    VOICE_VARS=$'# VOICE=workers-ai: Workers AI binding below (requires Cloudflare Workers Paid plan until H5 is measured)\nTRANSCRIPTION_ENGINE = "workers-ai"'
    VOICE_BLOCKS=$'[ai]\nbinding = "AI"\n\n[limits]\ncpu_ms = 300000'
    ;;
  http)
    TURL="${TRANSCRIPTION_URL:-}"
    [ -n "$TURL" ] || { echo "refused: VOICE=http requires TRANSCRIPTION_URL (a base http:// or https:// URL, e.g. https://whisper.example.com)" >&2; exit 2; }
    # A base URL, as on a box: the engine appends /v1/audio/transcriptions, so no query, no full endpoint (it would be
    # doubled) and no backslash (TOML reads it as an escape).
    [[ "$TURL" =~ ^https?://[A-Za-z0-9._:-]+(/[A-Za-z0-9._~/%+-]*)?$ ]] || { echo "refused: TRANSCRIPTION_URL must be a plain base http:// or https:// URL, without a query" >&2; exit 2; }
    [[ "${TURL%/}" == */audio/transcriptions ]] && { echo "refused: TRANSCRIPTION_URL is a base URL (e.g. https://whisper.example.com); the engine adds /v1/audio/transcriptions itself" >&2; exit 2; }
    VOICE_VARS=$'# VOICE=http: external HTTP transcription endpoint (optional bearer token: wrangler secret put TRANSCRIPTION_TOKEN -c workers/vault/wrangler.personal.gen.toml)\nTRANSCRIPTION_ENGINE = "http"\n'"TRANSCRIPTION_URL = \"$TURL\""
    if [ -n "${TRANSCRIPTION_MODEL:-}" ]; then
      [[ "$TRANSCRIPTION_MODEL" =~ ^[A-Za-z0-9._:/@-]+$ ]] || { echo "refused: TRANSCRIPTION_MODEL contains invalid characters" >&2; exit 2; }
      VOICE_VARS="${VOICE_VARS}"$'\n'"TRANSCRIPTION_MODEL = \"$TRANSCRIPTION_MODEL\""
    fi
    if [ -n "${TRANSCRIPTION_HTTP_EXTENSIONS:-}" ]; then
      case "$TRANSCRIPTION_HTTP_EXTENSIONS" in
        true|false)
          VOICE_VARS="${VOICE_VARS}"$'\n'"TRANSCRIPTION_HTTP_EXTENSIONS = \"$TRANSCRIPTION_HTTP_EXTENSIONS\""
          ;;
        *)
          echo "refused: TRANSCRIPTION_HTTP_EXTENSIONS must be true or false (got: $TRANSCRIPTION_HTTP_EXTENSIONS)" >&2; exit 2
          ;;
      esac
    fi
    VOICE_BLOCKS='# VOICE=http: no [ai] binding and no [limits] (Free plan safe)'
    ;;
  *)
    echo "refused: VOICE must be off, workers-ai or http (got: $VOICE)" >&2; exit 2
    ;;
esac
# workers.dev always; with PUBLIC_DOMAIN, the identity's Custom Domain too. The vault worker never takes a route.
ID_ROUTES='routes = []'; PUBLIC_ORIGIN="$ID_ORIGIN"; BOUND='# no PUBLIC_DOMAIN: the issuer is the only bound origin'
if [ -n "$PD" ]; then
  ID_ROUTES="routes = [{ pattern = \"$PD\", custom_domain = true }]"; PUBLIC_ORIGIN="https://$PD"; BOUND="BOUND_ORIGINS = \"$PUBLIC_ORIGIN\""
fi
sub() {
  sed -e "s|@PREFIX@|$PREFIX|g" -e "s|@D1_ID@|$D1_ID|g" -e "s|@VAULT_HOST@|$VAULT_HOST|g" \
      -e "s|@VAULT_ORIGIN@|https://$VAULT_HOST|g" -e "s|@IDENTITY_ORIGIN@|$ID_ORIGIN|g" -e "s|@PUBLIC_ORIGIN@|$PUBLIC_ORIGIN|g" \
      -e "s|@OWNER_PUBKEY@|$OWNER_PUBKEY|g" -e "s|@ADMIN_PUBKEYS@|$ADMIN_RAW|g" -e "s|@OWNER_PLAN@|$PLAN|g" \
      -e "s|@IDENTITY_ROUTES@|$ID_ROUTES|" -e "s|@BOUND_ORIGINS@|$BOUND|" -e "s|@TRUSTED_ISSUERS@|$TRUSTED|" "$1" \
  | VOICE_VARS="$VOICE_VARS" VOICE_BLOCKS="$VOICE_BLOCKS" awk '
    $0 == "@VOICE_VARS@" { print ENVIRON["VOICE_VARS"]; next }
    $0 == "@VOICE_BLOCKS@" { print ENVIRON["VOICE_BLOCKS"]; next }
    { print }
  '
}
OUT_BASE="${OUT_DIR:-$ROOT}"
mkdir -p "$OUT_BASE/workers/vault" "$OUT_BASE/workers/identity"
sub "$HERE/vault.toml.tmpl" > "$OUT_BASE/workers/vault/wrangler.personal.gen.toml"
sub "$HERE/identity.toml.tmpl" > "$OUT_BASE/workers/identity/wrangler.personal.gen.toml"
echo "rendered: vault $PREFIX-vault (https://$VAULT_HOST), identity $PREFIX-identity ($ID_ORIGIN)${PD:+; public name $PUBLIC_ORIGIN on the identity}; voice $VOICE"
