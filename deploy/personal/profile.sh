# deploy/personal/profile.sh: sourced by deploy.sh, render.sh and vault-limit.sh (not run on its own).
# load_profile FILE: refuse (exit 2) a profile that is missing, unreadable, not valid shell, or that leaves a
# multi-value list unquoted (ADMIN_PUBKEYS=a, b would run "b" as a command when sourced), then source it.
load_profile() {
  local f="$1" line key val
  [ -f "$f" ] && [ -r "$f" ] || { echo "refused: profile not found or not readable: $f" >&2; exit 2; }
  bash -n "$f" 2>/dev/null || { echo "refused: profile has a shell syntax error: $f" >&2; exit 2; }
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    if [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?(ADMIN_PUBKEYS|TRUSTED_ISSUERS)=([^\"\'][^#]*)$ ]]; then
      key="${BASH_REMATCH[2]}"; val="${BASH_REMATCH[3]}"; val="${val%"${val##*[![:space:]]}"}"
      if [[ "$val" =~ [[:space:]] ]]; then
        echo "refused: $key in profile has unquoted whitespace (quote multi-value lists like $key=\"a, b\" or omit spaces)" >&2
        exit 2
      fi
    fi
  done < "$f"
  # shellcheck disable=SC1090
  . "$f"
}
