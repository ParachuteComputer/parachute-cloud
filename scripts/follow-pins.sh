#!/usr/bin/env bash
# Move the two engine checkouts beside this repo to this version's pins, when they are the ones a deploy fetched.
#
# deploy/personal/deploy.sh fetches parachute-core and parachute-hub beside the clone at the pinned commits
# (materialize-vault-core.sh, materialize-door-contract.sh). A later version of this repo pins later commits, and the
# materialize scripts never switch a checkout that exists, so "pull and deploy again" refused with "not the pinned
# engine source" (T-476). This moves a checkout only when it is still exactly what a deploy fetched, so nothing can be
# lost: on no branch, its commit the one shallow commit that fetch brought (nothing local sits on it), no changes.
# Anyone's own clone (full history, a branch, a commit of their own, changes) is left alone, and the materialize
# scripts refuse it as before. Same overrides as those scripts.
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
  # as fetched: HEAD is the shallow commit `fetch --depth 1` brought. A full clone, or a commit made on top, is not.
  grep -qx "$(git -C "$dir" rev-parse HEAD)" "$(git -C "$dir" rev-parse --absolute-git-dir)/shallow" 2>/dev/null || return 0
  [ -z "$(git -C "$dir" status --porcelain)" ] || return 0                      # changed: someone's work
  git -C "$dir" fetch --quiet --depth 1 origin "$ref"
  # an ignored file of theirs (status doesn't list those) that the new pin tracks would be overwritten: leave it
  if [ -n "$(comm -12 <(git -C "$dir" ls-files -oi --exclude-standard | sort) <(git -C "$dir" ls-tree -r --name-only FETCH_HEAD | sort))" ]; then return 0; fi
  echo "moving $(basename "$dir") to this version's pin (${ref:0:7})"
  git -C "$dir" checkout --quiet --detach FETCH_HEAD
}

follow "${PARACHUTE_CORE_REPO:-$ROOT/../parachute-core}" "$PARACHUTE_CORE_REF"
follow "${PARACHUTE_HUB_REPO:-$ROOT/../parachute-hub}" "$DOOR_CONTRACT_HUB_REF"
