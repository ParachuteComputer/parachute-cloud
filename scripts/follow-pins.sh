#!/usr/bin/env bash
# Move the two engine checkouts beside this repo to this version's pins, when they are the ones a deploy fetched.
#
# deploy/personal/deploy.sh fetches parachute-core and parachute-hub beside the clone at the pinned commits
# (materialize-vault-core.sh, materialize-door-contract.sh). A later version of this repo pins later commits, and the
# materialize scripts never switch a checkout that exists, so "pull and deploy again" refused with "not the pinned
# engine source" (T-476). This moves a checkout only when nothing can be lost: it sits on no branch (detached, as the
# fetch left it) and has no changes. A checkout on a branch or with changes is someone's work: it is left alone, and
# the materialize scripts refuse it as before. Same overrides as those scripts.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=core-source.env
source "${CORE_SOURCE_FILE:-$ROOT/scripts/core-source.env}"
# shellcheck source=door-contract-source.env
source "${DOOR_CONTRACT_SOURCE_FILE:-$ROOT/scripts/door-contract-source.env}"

follow() { # DIR REF
  local dir="$1" ref="$2"
  git -C "$dir" rev-parse --is-inside-work-tree >/dev/null 2>&1 || return 0   # not fetched yet: materialize fetches it
  [ "$(git -C "$dir" rev-parse HEAD)" != "$ref" ] || return 0                  # at the pin already
  if git -C "$dir" symbolic-ref -q HEAD >/dev/null; then return 0; fi           # on a branch: someone's work
  [ -z "$(git -C "$dir" status --porcelain)" ] || return 0                      # changed: someone's work
  echo "moving $(basename "$dir") to this version's pin (${ref:0:7})"
  git -C "$dir" fetch --quiet --depth 1 origin "$ref"
  git -C "$dir" checkout --quiet --detach FETCH_HEAD
}

follow "${PARACHUTE_CORE_REPO:-$ROOT/../parachute-core}" "$PARACHUTE_CORE_REF"
follow "${PARACHUTE_HUB_REPO:-$ROOT/../parachute-hub}" "$DOOR_CONTRACT_HUB_REF"
