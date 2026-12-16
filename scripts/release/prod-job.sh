#!/usr/bin/env bash
# scripts/release/prod-job.sh: THE production deploy, as a sealed-card job (T-413). Production deploys from `door/0.9`,
# Cloud's trunk from the 0.9 move on (Aaron, 11-14), this way: a short-lived key per job on Aaron's card. deploy-prod.yml
# has no working key (its standing token was refused on 11-17, and production keeps no standing key in GitHub).
# It ships the commit staging proved to both production workers through scripts/deploy-prod.sh unchanged (its health
# gate, D1 migrations, then the vault worker before identity (T-641: the new
# identity mints skills_pin tokens an old vault refuses), the edge-propagation wait), then read-only checks and smoke-prod.ts. Any
# failure after a worker changed rolls BOTH back to the versions production ran before (EXPECT_LIVE_*; it refuses to
# start if production is on anything else). Run inside a sealed job card (payload: d1-write + workers-scripts-write,
# 600 s), after the staging card's SUMMARY.txt is all PASS:
#   OPERATOR_EMAIL_FILE=<file> python sealed/cli.py job --payload <payload.json> -- \
#     bash scripts/release/prod-job.sh <this checkout> <sha> <evidence dir> <staging evidence dir>
# The staging evidence is a SUMMARY.txt with a PASS line per suite (deploy-staging, health-proof, health-report-d1,
# t412-rows, smoke-staging, opimport, one-deploy, door-contracts) and "cloud <sha> on staging: ..." (T-413's staging job writes it).
# Every Cloudflare call gets its own child key through scripts/release/bunx (d1-write for D1, workers-scripts-write
# for the rest); `wrangler deploy` goes out as versions upload + deploy (the workers key may not re-PUT custom domains;
# check-triggers.sh refuses a release that changes routes, crons or DO migrations). A rollback is both workers under
# one key, kept the last 180 s of the window. Exit (also in <evidence dir>/exit-code.txt): 0 shipped and checked; 1
# failed and rolled back (proven); 2 refused, nothing changed; 3 the health gate said something got worse, nothing
# deployed; 4 a rollback that could not be proven: the "!!" lines give the commands to run by hand; 5 (FORWARD_ONLY_VAULT=1)
# identity rolled back, the vault stays on its new version and fixes forward: the "!!" lines give the next step. Nothing secret
# printed. Rehearsed by T-413's harness (fake wrangler, curl, sealed CLI; the real deploy-prod.sh).
# Inputs by env, each checked against production before anything changes: EXPECT_LIVE_VAULT / EXPECT_LIVE_IDENTITY (the
# versions production runs, the rollback targets) and PROD_LIVE (the commit they were built from, for check-triggers.sh);
# CUTOVER_DROP_MCP_ROUTES=1: one-shot T-573 route-cutover mode (or call scripts/release/cutover-mcp-routes.sh run ...);
# verifies the sole trigger diff from PROD_LIVE is the two removed my.parachute.computer /mcp* routes on vault, deploys
# identity first, deletes those two exact routes under sealed workers-routes-write, deploys vault, runs smoke-prod with
# EXPECT_MY_MCP=account, and restores those two routes FIRST before worker rollback if anything fails. It ran once (T-573)
# and keeps its own identity-first order (identity had to serve /mcp before the routes went); the normal path is vault first. Its card's
# payload must also allow the workers-routes-write template (Zone Workers Routes edit on parachute.computer; set
# CF_ZONE_ID on the card, or the key also needs Zone read to find the zone), and its rollback keeps 270 s.
# HEALTH_GATE_ACK: worse findings someone has already looked at and judged not to be this deploy's business, one
# "who|subject|kind" per line, "|reason" added when the finding has one (the full report's --json fields). The gate
# then passes only if every worse finding is one of them, and deploy-prod.sh gets HEALTH_GATE=ack for its own read of
# the gate seconds later; anything else worse stops the job as before (exit 3). The full report stays in
# <evidence dir>/private (0700); the log gets counts only.
# FORWARD_ONLY_VAULT=1: forward-only vault mode (T-700 C-2), for a release whose engine moves the vault's SQLite schema
# forward. A vault Durable Object that has booted the new engine is migrated for good, and an older vault worker can't
# read it, so once the vault worker has deployed it is NEVER rolled back: any failure rolls back identity alone (the new
# vault takes the old identity's tokens) and the job stops with exit 5 and the fix-forward step. Required, not guessed:
# the job refuses (exit 2) when the pinned engine's SCHEMA_VERSION (core schema.ts) is above PROD_VAULT_SCHEMA (the
# schema production's vault runs; default below) and FORWARD_ONLY_VAULT is not 1. After such a release, set
# PROD_VAULT_SCHEMA to the new schema; a pinned schema below PROD_VAULT_SCHEMA is refused (that worker can't read the
# vaults). Not with CUTOVER_DROP_MCP_ROUTES (retired; its own rollback order).
set -uo pipefail
CLOUD="$(cd "${1:?usage: prod-job.sh <cloud checkout> <sha> <evidence dir> <staging evidence dir>}" && pwd)"
WANT="${2:?sha}"; EVID="$(mkdir -p "${3:?evidence dir}" && cd "$3" && pwd)"; STG="$(cd "${4:?staging evidence dir}" && pwd)"
R="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"   # scripts/release: this script, the key shim, the checks
CF_ACCOUNT=d5d7c8646c3b69ce9f16bfd12ecbe98a
# What production runs by default: cloud next b77fc25, deployed 11-11 14:32 UTC (T-451; still live 11-18).
PROD_LIVE="${PROD_LIVE:-b77fc25}"
OLD_VAULT="${EXPECT_LIVE_VAULT:-7a62e925-0b2c-4b6c-9d5c-0fb0eab55b35}"
OLD_ID="${EXPECT_LIVE_IDENTITY:-2037efa6-7066-417e-83f0-19ce9e52198f}"
# The vault engine schema production runs: 32 (b77fc25 pins core 53f956f, SCHEMA_VERSION 32; C-1's pin is 32 too).
PROD_VAULT_SCHEMA="${PROD_VAULT_SCHEMA:-32}"
FWD="${FORWARD_ONLY_VAULT:-0}"
ISSUER=https://cloud.parachute.computer; MY=https://my.parachute.computer; VH=https://u.parachute.computer
WINDOW_S="${WINDOW_S:-600}"
# The broker refuses a mint with under 60 s left and revokes every key 30 s before the window ends; a mint can take
# up to 30 s to go live. KEY_MARGIN_S keeps the last 180 s for the rollback alone (one key, both workers: ~60 s).
KEY_MARGIN_S=180
# The T-573 cutover's rollback mints a second key (workers-routes-write) and makes up to four route calls before the
# workers roll back, so it keeps 270 s.
[ "${CUTOVER_DROP_MCP_ROUTES:-0}" = "1" ] && KEY_MARGIN_S=270
export PY="${PY:-$HOME/REPOS/hermes-agent/.venv/bin/python}"
export TMPDIR="${TMPDIR:-$HOME/.cache/parachute-release-tmp}"; export WRANGLER_LOG_PATH="$TMPDIR/wrangler-logs-prod"
export PATH="$R:$HOME/.bun/bin:$PATH" CLOUDFLARE_ACCOUNT_ID="$CF_ACCOUNT" WRANGLER_SEND_METRICS=false WRANGLER_LOG_SANITIZE=true
export SHIM_LOG="$EVID/keys.log" DEPLOYED_LOG="$EVID/deployed.txt" WANT_SHA="$WANT" DEPLOY_MESSAGE="prod-job: cloud ${WANT:0:7}"
mkdir -p "$TMPDIR"; : > "$DEPLOYED_LOG"
unset SPA_SOURCE_FILE APP_REPO   # the pin is this checkout's own file, and the app its sibling: nothing from the caller's environment
APP="$CLOUD/../$(. "$CLOUD/scripts/spa-source.env"; echo "${SPA_APP_REPO##*/}")"; OPF="${OPERATOR_EMAIL_FILE:?OPERATOR_EMAIL_FILE: a file holding only DEV_USER_EMAIL=<the production operator address>}"; DS="$CLOUD/workers/identity/.dev-secrets"
T0=$(date +%s)
trap 'echo "$?" > "$EVID/exit-code.txt"' EXIT   # launch-card.sh runs the job detached: the code is kept here
step() { echo "== $(date -u +%H:%M:%S) +$(( $(date +%s) - T0 ))s $*" | tee -a "$EVID/log.txt"; }
refuse() { echo "refused: $*" | tee -a "$EVID/log.txt" >&2; exit 2; }
left() { echo $(( T0 + WINDOW_S - KEY_MARGIN_S - $(date +%s) )); }   # seconds left for anything but a rollback
export SEALED="${SEALED:-$HOME/Code/uni-ops/sealed/cli.py}"
RBX="${REAL_BUNX:-$HOME/.bun/bin/bunx}"
DELETED_ROUTES_FILE="$EVID/deleted-mcp-routes.json"; rm -f "$DELETED_ROUTES_FILE"   # never restore an earlier run's routes
edge() { curl -s --max-time 10 "$ISSUER/health" | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("version") or "")' 2>/dev/null || true; }
# lives: "<vault> <identity>", the version at 100% of each, both read under ONE key (two tries each); "-" when
# unreadable or split. One mint, not two: mints are what the window's time goes on.
lives() {
  local out
  out="$(cd "$HOME/Code/uni-ops" && "$PY" -I "$SEALED" job-child workers-scripts-write -- bash -c '
    cd "$0"; export CLOUDFLARE_API_TOKEN="$(cat <&"$UNI_SEALED_FD")"
    for n in parachute-vault-do parachute-identity; do
      v=""; for i in 1 2; do v="$("$1" wrangler deployments status --name "$n" --json 2>/dev/null | python3 -I "$2")"; [ -n "$v" ] && break; sleep 3; done
      printf "%s " "${v:--}"
    done' "$CLOUD/workers" "$RBX" "$R/version-at-100.py" 2>/dev/null)"
  set -- $out; echo "${1:--} ${2:--}"
}
# --- refusals: nothing has changed yet ---
[ "${UNI_SEALED_ACCOUNT_ID:-}" = "$CF_ACCOUNT" ] || refuse "the job is not on the Parachute account"
[ "$(git -C "$CLOUD" rev-parse HEAD)" = "$WANT" ] || refuse "checkout is not $WANT"
[ -z "$(git -C "$CLOUD" status --porcelain --untracked-files=no)" ] || refuse "checkout has local changes"
CORE_WANT="$(. "$CLOUD/scripts/core-source.env"; echo "$PARACHUTE_CORE_REF")"
[ "$(git -C "$CLOUD/../parachute-core" rev-parse HEAD)" = "$CORE_WANT" ] || refuse "core checkout is not the pin"
# The vault's one-way schema boundary: the pinned engine's SCHEMA_VERSION against what production's vault runs.
case "$FWD" in 0|1) ;; *) refuse "FORWARD_ONLY_VAULT is 1 or unset" ;; esac
[[ "$PROD_VAULT_SCHEMA" =~ ^[0-9]+$ ]] || refuse "PROD_VAULT_SCHEMA is not a number"
CORE_DIR="$(. "$CLOUD/scripts/core-source.env"; echo "${CORE_ENGINE_DIR:-packages/vault/core}")"
NEW_SCHEMA="$(sed -n 's/^export const SCHEMA_VERSION = \([0-9][0-9]*\);.*/\1/p' "$CLOUD/../parachute-core/$CORE_DIR/src/schema.ts" 2>/dev/null | head -1)"
[ -n "$NEW_SCHEMA" ] || refuse "can't read the pinned engine's SCHEMA_VERSION ($CORE_DIR/src/schema.ts)"
[ "$NEW_SCHEMA" -ge "$PROD_VAULT_SCHEMA" ] || refuse "the pinned engine's schema $NEW_SCHEMA is older than production's vaults ($PROD_VAULT_SCHEMA): that vault worker can't read them"
if [ "$NEW_SCHEMA" -gt "$PROD_VAULT_SCHEMA" ] && [ "$FWD" != 1 ]; then
  refuse "the vault engine schema goes $PROD_VAULT_SCHEMA -> $NEW_SCHEMA, one way: an older vault worker can't read a migrated vault, so this release runs only with FORWARD_ONLY_VAULT=1 (the vault is never rolled back; it fixes forward)"
fi
[ "$FWD" = 1 ] && [ "${CUTOVER_DROP_MCP_ROUTES:-0}" = "1" ] && refuse "FORWARD_ONLY_VAULT=1 and CUTOVER_DROP_MCP_ROUTES=1 don't go together: ship them as two releases (A: the route cutover at schema 32; then a format 2 backup of every vault, kept aside; B: FORWARD_ONLY_VAULT=1 with PROD_LIVE=A). See scripts/release/README.md, \"Production from b77fc25 to schema 35: two releases\""
HUB_WANT="$(. "$CLOUD/scripts/door-contract-source.env"; echo "$DOOR_CONTRACT_HUB_REF")"
[ "$(git -C "$CLOUD/../parachute-hub" rev-parse HEAD)" = "$HUB_WANT" ] || refuse "hub checkout is not the door-contract pin"
SPA_REF="$(. "$CLOUD/scripts/spa-source.env"; echo "$SPA_APP_REF")"; SPA_WANT="$(. "$CLOUD/scripts/spa-source.env"; echo "$SPA_APP_VERSION")"
[ "$(git -C "$APP" rev-parse HEAD)" = "$SPA_REF" ] || refuse "app checkout is not the SPA pin"
[ -z "$(git -C "$APP" status --porcelain | grep -v '^ M meta.json$')" ] || refuse "app checkout has changes beyond meta.json"
# the older app's build rewrites its meta.json; build-spa.sh would refuse the checkout (the Parachute app has no such file)
if git -C "$APP" ls-files --error-unmatch meta.json >/dev/null 2>&1; then git -C "$APP" checkout -- meta.json; fi
git -C "$CLOUD" cat-file -e "$PROD_LIVE^{commit}" 2>/dev/null || refuse "PROD_LIVE $PROD_LIVE is no commit this checkout has"
if [ "${CUTOVER_DROP_MCP_ROUTES:-0}" = "1" ]; then
  bash "$R/cutover-mcp-routes.sh" verify-diff "$CLOUD" "$PROD_LIVE" "$WANT" > "$EVID/check-triggers.txt" \
    || refuse "routes/crons/DO migrations diff is not solely the two T-573 my./mcp* routes"
else
  bash "$R/check-triggers.sh" "$CLOUD" "$PROD_LIVE" "$WANT" > "$EVID/check-triggers.txt" \
    || refuse "routes/crons/DO migrations changed since $PROD_LIVE"
fi
# Staging proved this code: every suite passed on a deploy of a commit whose difference from this one is only the
# smoke scripts and the package version line (nothing that reaches a worker bundle).
S="$STG/SUMMARY.txt"; [ -f "$S" ] || refuse "no staging SUMMARY.txt in $STG"
! grep -qE '^(FAIL|REFUSED)' "$S" || refuse "staging has a FAIL: $(grep -E '^(FAIL|REFUSED)' "$S" | head -1 | cut -c1-80)"
REQUIRED_SUITES=(deploy-staging health-proof health-report-d1 t412-rows smoke-staging opimport one-deploy door-contracts)
for suite in "${REQUIRED_SUITES[@]}"; do
  grep -qE "^PASS ${suite}([[:space:]]|$)" "$S" || refuse "staging has no PASS for $suite"
done
STAGED="$(sed -n 's/^cloud \([0-9a-f]\{40\}\) on staging:.*/\1/p' "$S" | tail -1)"
[ -n "$STAGED" ] && git -C "$CLOUD" cat-file -e "$STAGED^{commit}" 2>/dev/null || refuse "staging SUMMARY.txt names no commit this checkout has"
OTHER="$(git -C "$CLOUD" diff --name-only "$STAGED" "$WANT" | grep -vE '^scripts/smoke-[a-z0-9-]+\.ts$|^package\.json$')"
[ -z "$OTHER" ] || refuse "$WANT differs from the staged ${STAGED:0:7} beyond the smoke scripts: $(echo $OTHER | cut -c1-120)"
[ -z "$(git -C "$CLOUD" diff "$STAGED" "$WANT" -- package.json | grep -E '^[+-][^+-]' | grep -vE '^[+-]\s*"version": ')" ] \
  || refuse "package.json differs from the staged ${STAGED:0:7} beyond its version line"
timeout -k 5 30 git -C "$CLOUD" fetch -q origin 2>/dev/null
[ -n "$(git -C "$CLOUD" branch -r --contains "$WANT" 2>/dev/null)" ] || refuse "$WANT is on no origin branch: production runs a commit the repo has"
# smoke-prod.ts reads the operator address from .dev-secrets: production's, never the made-up staging user.
[ -f "$OPF" ] && grep -q '^DEV_USER_EMAIL=.' "$OPF" && ! grep -q '^DEV_USER_PASSWORD' "$OPF" || refuse "no email-only $OPF"
! grep -q '@example\.com$' <(grep '^DEV_USER_EMAIL=' "$OPF") || refuse "$OPF holds a made-up address"
# The operator-import doors answer 404 without OPS_RUN_TOKEN, and the checks below would roll back on that.
[ "$(curl -s --max-time 10 -o /dev/null -w '%{http_code}' -X POST "$ISSUER/ops/snapshot-run")" = 401 ] || refuse "OPS_RUN_TOKEN is not set on production"
BK="$TMPDIR/dev-secrets.before.$$"
if [ -f "$DS" ]; then cp -p "$DS" "$BK" || refuse "could not keep a copy of $DS"; fi
trap 'rc=$?; if [ -f "$BK" ]; then mv -f "$BK" "$DS"; else rm -f "$DS"; fi; echo "$rc" > "$EVID/exit-code.txt"' EXIT
(umask 077; cp "$OPF" "$DS") && cmp -s "$OPF" "$DS" || refuse "could not put the operator address in place for smoke-prod"

step "cloud $(git -C "$CLOUD" log --oneline -1 | cut -c1-70) (staged ${STAGED:0:7}); core ${CORE_WANT:0:7}; app $SPA_WANT"
[ "$FWD" = 1 ] && step "forward-only vault: schema $PROD_VAULT_SCHEMA -> $NEW_SCHEMA; once deployed the vault is never rolled back, only identity"
# Production must be exactly where we think it is, or the rollback targets are wrong.
read -r LV LI <<<"$(lives)"; E0="$(edge)"
echo "before: parachute-vault-do ${LV:-?}, parachute-identity ${LI:-?}, edge ${E0:-?}" | tee "$EVID/versions-before.txt"
[ "$LV" = "$OLD_VAULT" ] && [ "$LI" = "$OLD_ID" ] && [ "$E0" = "$OLD_ID" ] \
  || refuse "production is not on ${PROD_LIVE}'s versions (vault $OLD_VAULT, identity $OLD_ID): look first; set EXPECT_LIVE_VAULT/EXPECT_LIVE_IDENTITY only after checking"

# rollback <why>: both workers back to PROD_LIVE's versions under ONE key (identity first: the deploy's order, reversed,
# so an old vault never meets the new identity's skills_pin tokens),
# no reads before it (rolling back a worker that never moved is a harmless new deployment of the same version), then
# proof: the edge serves the old identity and the vault reads back old. Exit 1 when proven, 4 when not.
# FORWARD_ONLY_VAULT=1: identity alone; the vault is never rolled back. Exit 1 when identity is proven back and the vault
# never moved, 5 when identity is back and the vault stays on its new version (fix forward), 4 when identity isn't proven.
rollback() {
  local why="$1" out routes_ok=1 pairs=("parachute-identity $OLD_ID identity" "parachute-vault-do $OLD_VAULT vault")
  [ "$FWD" = 1 ] && pairs=("parachute-identity $OLD_ID identity")
  step "!! $why -> rolling back to ${PROD_LIVE}'s state"; echo "why: $why" >> "$EVID/rollback.txt"
  # T-573 route cutover: if any my./mcp* zone routes were deleted, re-create them FIRST before rolling back
  # identity/vault so my./mcp never falls through to an older identity worker without /mcp.
  if [ -s "$DELETED_ROUTES_FILE" ]; then
    step "!! restoring deleted T-573 /mcp* zone routes FIRST before worker rollback"
    # bounded, so the workers' own rollback still has its key time when Cloudflare or the routes key is slow
    if timeout -k 5 120 bash "$R/cutover-mcp-routes.sh" restore "$DELETED_ROUTES_FILE" >> "$EVID/rollback.txt" 2>&1; then
      echo "T-573 /mcp* routes restored" | tee -a "$EVID/rollback.txt"
    else
      routes_ok=0
      echo "!! ROUTE RESTORE FAILED: by hand re-create the routes in $DELETED_ROUTES_FILE on zone parachute.computer" | tee -a "$EVID/rollback.txt"
    fi
  fi
  out="$(cd "$HOME/Code/uni-ops" && "$PY" -I "$SEALED" job-child workers-scripts-write -- bash -c '
    cd "$0"; export CLOUDFLARE_API_TOKEN="$(cat <&"$UNI_SEALED_FD")"; rb="$1"; shift
    for pair in "$@"; do
      set -- $pair; done_=0
      for i in 1 2 3; do
        if (cd "$3" && "$rb" wrangler rollback "$2" --name "$1" -m "prod-job: a check failed; back to the versions before" -y) > /dev/null 2>&1; then
          echo "$1 rolled back to $2"; done_=1; break; fi
        sleep 5
      done
      [ $done_ = 1 ] || echo "!! ROLLBACK FAILED for $1: by hand: wrangler rollback $2 --name $1"
    done' "$CLOUD/workers" "$RBX" "${pairs[@]}" 2>&1)"
  echo "$out" | grep -E "rolled back|ROLLBACK FAILED|refused|minted" | tee -a "$EVID/rollback.txt"
  [ "$FWD" = 1 ] || grep -q "parachute-vault-do rolled back" <<<"$out" || echo "!! ROLLBACK FAILED for parachute-vault-do (no key, or wrangler refused): by hand: wrangler rollback $OLD_VAULT --name parachute-vault-do" | tee -a "$EVID/rollback.txt"
  grep -q "parachute-identity rolled back" <<<"$out" || echo "!! ROLLBACK FAILED for parachute-identity (no key, or wrangler refused): by hand: wrangler rollback $OLD_ID --name parachute-identity" | tee -a "$EVID/rollback.txt"
  local e="" v
  for i in $(seq 1 30); do e="$(edge)"; [ "$e" = "$OLD_ID" ] && break; sleep 3; done
  read -r v i <<<"$(lives)"
  echo "after rollback: edge ${e:-?}, vault $v, identity $i, routes_ok=$routes_ok (- = unreadable)" | tee -a "$EVID/rollback.txt"
  if [ "$FWD" = 1 ]; then
    if grep -q "parachute-identity rolled back" <<<"$out" && [ "$e" = "$OLD_ID" ] && { [ "$i" = "$OLD_ID" ] || [ "$i" = - ]; }; then
      [ "$v" = "$OLD_VAULT" ] && { step "rolled back: identity is on ${PROD_LIVE}'s version again; the vault never moved"; exit 1; }
      step "!! identity rolled back to $OLD_ID. The vault stays on ${v/#-/its new version (unreadable now)}: it crossed to engine schema $NEW_SCHEMA, which an older vault worker can't read, so it is NEVER rolled back (FORWARD_ONLY_VAULT=1). The new vault takes the old identity's tokens."
      step "!! next: fix the vault forward. Land the fix on door/0.9, let staging prove it, then run prod-job.sh again with FORWARD_ONLY_VAULT=1 EXPECT_LIVE_VAULT=<the vault's version now, $v> EXPECT_LIVE_IDENTITY=$OLD_ID PROD_VAULT_SCHEMA=$NEW_SCHEMA. Do not run wrangler rollback on parachute-vault-do."
      exit 5
    fi
    step "!! IDENTITY NOT ROLLED BACK (edge ${e:-?}, identity ${i:-?}): by hand: wrangler rollback $OLD_ID --name parachute-identity"
    step "!!   the vault (${v:-?}) is forward-only: never roll it back; fix it forward"; exit 4
  fi
  # Proven only if route restore (when needed) and both worker rollbacks succeeded AND what we can read says old:
  # the edge alone can still show the old identity when the new one never propagated, while the worker itself is on the new version.
  if [ "$routes_ok" = 1 ] && grep -q "parachute-vault-do rolled back" <<<"$out" && grep -q "parachute-identity rolled back" <<<"$out" \
     && [ "$e" = "$OLD_ID" ] && { [ "$v" = "$OLD_VAULT" ] || [ "$v" = - ]; } && { [ "$i" = "$OLD_ID" ] || [ "$i" = - ]; }; then
    step "rolled back: production is on ${PROD_LIVE}'s versions again"; exit 1
  fi
  step "!! PRODUCTION NOT ROLLED BACK (edge ${e:-?}, vault ${v:-?}, identity ${i:-?}, routes_ok=$routes_ok): check and roll back by hand:"
  [ "$routes_ok" = 1 ] || step "!!   restore the routes in $DELETED_ROUTES_FILE first"
  step "!!   wrangler rollback $OLD_VAULT --name parachute-vault-do ; wrangler rollback $OLD_ID --name parachute-identity"; exit 4
}
# wait_edge <version> <max s>: poll the identity edge until it serves <version>, never past the key budget.
wait_edge() { local end=$(( $(date +%s) + $2 )); while :; do [ "$(edge)" = "$1" ] && return 0; [ "$(date +%s)" -lt "$end" ] && [ "$(left)" -gt 0 ] || return 1; sleep 3; done; }

# --- the health gate, read on its own first: an unreadable report must stop us, not wave the deploy through ---
unset HEALTH_GATE
step "1. health gate (read-only D1 SELECTs; verdict and counts only)"
if [ -z "${HEALTH_GATE_ACK:-}" ]; then
  (cd "$CLOUD" && timeout -k 10 150 bun scripts/health-report.ts --d1 parachute-identity --gate --public) > "$EVID/health-gate.txt" 2>&1; G=$?
else
  # One read, in full: the report and its findings go to a private folder (0700), the log gets counts only.
  P="$EVID/private"; mkdir -p "$P" && chmod 700 "$P" && rm -f "$P/health.json" || refuse "could not make $P"
  (cd "$CLOUD" && timeout -k 10 150 bun scripts/health-report.ts --d1 parachute-identity --gate --json "$P/health.json") > "$P/health.txt" 2>&1; G=$?
  chmod 600 "$P/health.txt" "$P/health.json" 2>/dev/null
  if [ $G = 0 ] || [ $G = 3 ]; then
    ACK="$(HEALTH_GATE_ACK="$HEALTH_GATE_ACK" python3 -I -c 'import json,os,sys
ack={l.strip() for l in os.environ["HEALTH_GATE_ACK"].splitlines() if l.strip()}
w=json.load(open(sys.argv[1]))["worse"]
left=[f for f in w if "|".join([f["who"],f["subject"],f["kind"]]+([f["reason"]] if f.get("reason") else [])) not in ack]
print(len(w), len(left))' "$P/health.json" 2>/dev/null)"
    read -r NW NLEFT <<<"$ACK"
    if [ -z "${NLEFT:-}" ]; then G=1; echo "health: the full report's findings could not be read" > "$EVID/health-gate.txt"
    elif [ "$NW" = 0 ]; then echo "health: ok" > "$EVID/health-gate.txt"
    else echo "health: worse: $NW findings, $(( NW - NLEFT )) of them acknowledged (HEALTH_GATE_ACK), $NLEFT not" > "$EVID/health-gate.txt"; fi
    if [ $G = 3 ] && [ "${NLEFT:-}" = 0 ]; then G=0; export HEALTH_GATE=ack; fi   # for deploy-prod.sh's own read
  else echo "health: the report could not be read (exit $G)" > "$EVID/health-gate.txt"; fi
fi
cat "$EVID/health-gate.txt" | tail -3
case $G in
  0) ;;
  3) step "the health gate says something got worse for users: nothing deployed. Read the full report (cloud-health/tools/health-prod-job.sh) first"; exit 3 ;;
  *) refuse "the health report could not be read (exit $G): not deploying without the gate" ;;
esac

# --- deploy ---
[ "$(left)" -ge 240 ] || refuse "only $(left) s left before the rollback reserve: not starting a deploy that may not finish"
if [ "${CUTOVER_DROP_MCP_ROUTES:-0}" = "1" ]; then
  step "2. T-573 route-cutover deploy (identity -> delete 2 /mcp* routes -> vault)"
  case "$(. "$CLOUD/scripts/core-source.env"; echo "$PARACHUTE_CORE_VERSION")" in
    0.8.* | 0.9.*) ;;
    *) refuse "this checkout pins an engine production doesn't take (0.8 or 0.9 only)" ;;
  esac
  tmo() { timeout -k 10 $(( $(left) > 60 ? $(left) : 60 )) "$@"; }   # no cutover step may eat the rollback's reserve
  (cd "$CLOUD" && tmo bash -c 'bash scripts/materialize-vault-core.sh && bash scripts/materialize-door-contract.sh && bun install && bash scripts/build-spa.sh') > "$EVID/deploy-prod.txt" 2>&1 \
    || { tail -10 "$EVID/deploy-prod.txt" | tee -a "$EVID/log.txt"; step "cutover prep failed before any Cloudflare change: nothing to roll back"; exit 1; }
  (cd "$CLOUD/workers/identity" && tmo bunx wrangler d1 migrations apply parachute-identity --remote --env="") >> "$EVID/deploy-prod.txt" 2>&1 \
    || { tail -10 "$EVID/deploy-prod.txt" | tee -a "$EVID/log.txt"; step "D1 migrations failed before any worker changed: nothing to roll back"; exit 1; }
  step "2a. deploy parachute-identity first (with /mcp + VAULT_SERVICE)"
  (cd "$CLOUD/workers/identity" && tmo bunx wrangler deploy --env="") >> "$EVID/deploy-prod.txt" 2>&1 \
    || rollback "parachute-identity deploy failed during T-573 cutover"
  DI="$(awk '$1=="parachute-identity"{v=$2} END{print v}' "$DEPLOYED_LOG")"
  [ -n "$DI" ] || rollback "parachute-identity deploy recorded no version id"
  wait_edge "$DI" 90 || rollback "parachute-identity $DI did not propagate to the edge before route cutover"
  [ "$(left)" -ge 60 ] || rollback "only $(left) s left before rollback reserve: stopping before deleting T-573 routes"
  step "2b. delete the two T-573 my.parachute.computer /mcp* zone routes"
  tmo bash "$R/cutover-mcp-routes.sh" delete "$DELETED_ROUTES_FILE" >> "$EVID/deploy-prod.txt" 2>&1 \
    || rollback "failed to delete T-573 /mcp* zone routes"
  [ "$(left)" -ge 90 ] || rollback "only $(left) s left: not starting the vault deploy after T-573 route deletion"
  step "2c. deploy parachute-vault-do"
  (cd "$CLOUD/workers/vault" && tmo bunx wrangler deploy --env="") >> "$EVID/deploy-prod.txt" 2>&1 \
    || rollback "parachute-vault-do deploy failed after T-573 route deletion"
  grep -E "^cutover:|^Uploaded |^Deployed |^Migrat|^No migrations|^ERROR|^shim:" "$EVID/deploy-prod.txt" | cut -c1-160 | tee -a "$EVID/log.txt"
  read -r NV NI <<<"$(lives)"; [ "$NV" = - ] && NV=""; [ "$NI" = - ] && NI=""
  DV="$(awk '$1=="parachute-vault-do"{v=$2} END{print v}' "$DEPLOYED_LOG")"
  [ -n "$NV" ] && [ "$NV" = "$DV" ] || rollback "vault is on ${NV:-?}, not the version this job uploaded (${DV:-none})"
  [ -n "$NI" ] && [ "$NI" = "$DI" ] || rollback "identity is on ${NI:-?}, not the version this job uploaded (${DI:-none})"
  echo "deployed: parachute-vault-do $NV, parachute-identity $NI (edge $NI)" | tee "$EVID/versions-after.txt"
else
  step "2. scripts/deploy-prod.sh"
  (cd "$CLOUD" && timeout -k 10 $(( $(left) > 60 ? $(left) : 60 )) bash scripts/deploy-prod.sh) > "$EVID/deploy-prod.txt" 2>&1; DEP=$?
  grep -E "^health|STOP|WARNING|Migrat|No migrations|Uploaded|Deployed|New version live|ERROR|shim:" "$EVID/deploy-prod.txt" | cut -c1-160 | tee -a "$EVID/log.txt"
  if [ $DEP != 0 ] && grep -q '^STOP: the health report' "$EVID/deploy-prod.txt" && ! grep -q '^Uploaded ' "$EVID/deploy-prod.txt"; then
    step "deploy-prod.sh's own gate stopped it before any change: nothing deployed"; exit 3
  fi
  # Killed by its timeout, or no time left: roll back now, without spending the reserve on reads.
  if [ $DEP != 0 ] && { [ $DEP = 124 ] || [ $DEP = 137 ] || [ "$(left)" -le 0 ]; }; then
    grep -q '^Uploaded ' "$EVID/deploy-prod.txt" || { step "deploy-prod.sh stopped (exit $DEP) before any upload: nothing to roll back"; exit 1; }
    rollback "deploy-prod.sh was stopped (exit $DEP) with $(( $(left) + KEY_MARGIN_S )) s of the window left"
  fi
  read -r NV NI <<<"$(lives)"; [ "$NV" = - ] && NV=""; [ "$NI" = - ] && NI=""
  echo "after deploy-prod.sh (exit $DEP): vault ${NV:-?}, identity ${NI:-?}" | tee -a "$EVID/log.txt"
  if [ $DEP != 0 ]; then
    if [ "$NV" = "$OLD_VAULT" ] && [ "$NI" = "$OLD_ID" ] && ! grep -q '^Uploaded ' "$EVID/deploy-prod.txt"; then
      step "deploy-prod.sh failed before any worker changed (D1 migrations may have applied: additive). Nothing to roll back"; exit 1
    fi
    # Only "the edge has not moved yet" earns more time: both workers new, and the edge still serving the OLD version.
    if [ -n "$NV" ] && [ -n "$NI" ] && [ "$NV" != "$OLD_VAULT" ] && [ "$NI" != "$OLD_ID" ] && { E1="$(edge)"; [ "$E1" = "$OLD_ID" ] || [ "$E1" = "$NI" ]; } \
       && grep -q 'still reports the PRE-deploy version' "$EVID/deploy-prod.txt"; then
      step "both workers are on new versions; only the edge wait ran out (edge now ${E1:-?}). Waiting up to 120 s more"
      wait_edge "$NI" 120 || rollback "the edge does not serve $NI after the extra wait"
    else
      rollback "deploy-prod.sh failed (exit $DEP) with vault ${NV:-?} / identity ${NI:-?}"
    fi
  fi
  DV="$(awk '$1=="parachute-vault-do"{v=$2} END{print v}' "$DEPLOYED_LOG")"; DI="$(awk '$1=="parachute-identity"{v=$2} END{print v}' "$DEPLOYED_LOG")"
  [ -n "$NV" ] && [ "$NV" = "$DV" ] || rollback "vault is on ${NV:-?}, not the version this job uploaded (${DV:-none})"
  [ -n "$NI" ] && [ "$NI" = "$DI" ] || rollback "identity is on ${NI:-?}, not the version this job uploaded (${DI:-none})"
  wait_edge "$NI" 90 || rollback "the edge does not serve $NI"
  echo "deployed: parachute-vault-do $NV, parachute-identity $NI (edge $NI)" | tee "$EVID/versions-after.txt"
fi

# --- read-only checks, then smoke-prod ---
step "3. read-only checks"
C="$EVID/checks.txt"; : > "$C"
chk() { echo "$1 -> $2" | tee -a "$C"; [ "$2" = "$3" ] || rollback "$1 answered '$2', not '$3'"; }
for d in "" /file /status /read-token /finish /abort; do
  c=""; for i in $(seq 1 10); do c="$(curl -s --max-time 10 -o /dev/null -w '%{http_code}' -X POST "$ISSUER/ops/vault-import$d")"; [ "$c" = 401 ] || [ "$(left)" -le 0 ] && break; sleep 3; done
  chk "POST /ops/vault-import$d without a bearer" "$c" 401
done
for d in "" /status /digest /finish; do
  c=""; for i in $(seq 1 10); do c="$(curl -s --max-time 10 -o /dev/null -w '%{http_code}' -X POST "$ISSUER/ops/history-import$d")"; [ "$c" = 401 ] || [ "$(left)" -le 0 ] && break; sleep 3; done
  chk "POST /ops/history-import$d without a bearer" "$c" 401
done
oh="$(curl -s --max-time 10 -o /dev/null -w '%{http_code}' "$ISSUER/ops/health")"   # 404 while its token is unset, 401 once set
chk "GET /ops/health without a bearer (401 or 404)" "$([ "$oh" = 401 ] || [ "$oh" = 404 ] && echo refused || echo "$oh")" refused
wk="$(curl -s --max-time 10 "$MY/.well-known/parachute-account" | python3 -I -c 'import json,sys
j=json.load(sys.stdin); c=json.dumps(j.get("capabilities",j))
print(j.get("billing_mode"), "account_delete" in c and "connections" in c)' 2>/dev/null)"
chk "my. well-known billing_mode, delete+connections" "$wk" "open_beta True"
chk "cloud. authorize" "$(curl -s --max-time 10 -o /dev/null -w '%{http_code} %{redirect_url}' "$ISSUER/oauth/authorize?client_id=probe&response_type=code&redirect_uri=https%3A%2F%2Fexample.com%2Fcb&code_challenge=x&code_challenge_method=S256" | cut -d'?' -f1)" "302 $MY/oauth/authorize"
chk "u. /health" "$(curl -s --max-time 10 -o /dev/null -w '%{http_code}' "$VH/health")" 200
chk "import-status without a token" "$(curl -s --max-time 10 -o /dev/null -w '%{http_code}' "$VH/vault/t413-probe-none/api/internal/import-status")" 401
chk "browser GET /vault/<none>" "$(curl -s --max-time 10 -o /dev/null -w '%{http_code} %{redirect_url}' -H 'accept: text/html' "$VH/vault/t413-probe-none")" "302 $MY/v/t413-probe-none"
chk "api GET /vault/<none>" "$(curl -s --max-time 10 -o /dev/null -w '%{http_code}' -H 'accept: application/json' "$VH/vault/t413-probe-none")" 401
chk "POST /__test/health-collect" "$(curl -s --max-time 10 -o /dev/null -w '%{http_code}' -X POST "$ISSUER/__test/health-collect?vault=x")" 404
chk "my. /.parachute/info app version" "$(curl -s --max-time 10 "$MY/.parachute/info" | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("version",""))' 2>/dev/null)" "$SPA_WANT"
L=$(left); step "4. smoke-prod.ts (up to $(( L < 240 ? L : 240 )) s; $L s before only the rollback's time is left)"
[ "$L" -ge 45 ] || rollback "no time left to run smoke-prod inside the key window"
SMOKE_ENV=()
[ "${CUTOVER_DROP_MCP_ROUTES:-0}" = "1" ] && SMOKE_ENV=(EXPECT_MY_MCP=account)
(cd "$CLOUD" && timeout -k 10 "$(( L < 240 ? L : 240 ))" env "${SMOKE_ENV[@]}" bun scripts/smoke-prod.ts) > "$EVID/smoke-prod.txt" 2>&1 || { tail -4 "$EVID/smoke-prod.txt"; rollback "smoke-prod failed or ran out of time"; }
tail -1 "$EVID/smoke-prod.txt" | tee -a "$C"
if [ "$FWD" = 1 ]; then
  echo "rollback target if needed later: identity $OLD_ID (wrangler rollback <id> --name parachute-identity); the vault is forward-only from here (engine schema $NEW_SCHEMA): never roll it back, fix forward; next release: PROD_VAULT_SCHEMA=$NEW_SCHEMA" | tee -a "$C"
else
  echo "rollback targets if needed later: vault $OLD_VAULT / identity $OLD_ID (wrangler rollback <id> --name <worker>)" | tee -a "$C"
fi
step "shipped: cloud ${WANT:0:7} on production, checks + smoke-prod passed"
