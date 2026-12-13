#!/usr/bin/env bash
set -euo pipefail

RUNNER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$RUNNER_DIR/.env"

if [[ -f "$ENV_FILE" ]]; then
  while IFS= read -r raw_line || [[ -n "$raw_line" ]]; do
    line="${raw_line#"${raw_line%%[![:space:]]*}"}"
    [[ -z "$line" || "$line" == \#* || "$line" != *=* ]] && continue
    key="${line%%=*}"
    val="${line#*=}"
    key="${key%"${key##*[![:space:]]}"}"
    val="${val#"${val%%[![:space:]]*}"}"
    val="${val%"${val##*[![:space:]]}"}"
    if (( ${#val} >= 2 )) && [[ ( "$val" == \"*\" && "$val" == *\" ) || ( "$val" == \'*\' && "$val" == *\' ) ]]; then
      val="${val:1:${#val}-2}"
    fi
    case "$key" in
      CHROME_PROFILE_DIR|CHROME_DEBUG_PORT|CHROME_BIN|SF_ROOT)
        if [[ -z "${!key:-}" ]]; then
          export "$key=$val"
        fi
        ;;
    esac
  done < "$ENV_FILE"
fi

find_sf_root() {
  if [[ -n "${SF_ROOT:-}" && -d "${SF_ROOT%/}/shared/chrome-profiles" ]]; then
    printf '%s\n' "${SF_ROOT%/}"
    return 0
  fi
  local cur="$RUNNER_DIR"
  while [[ "$cur" != "/" ]]; do
    if [[ -d "$cur/shared/chrome-profiles" ]]; then
      printf '%s\n' "$cur"
      return 0
    fi
    cur="$(dirname "$cur")"
  done
  if [[ -d "/Volumes/WD_BLACK/Documents/SoftwareFactory/shared/chrome-profiles" ]]; then
    printf '%s\n' "/Volumes/WD_BLACK/Documents/SoftwareFactory"
    return 0
  fi
  return 1
}

ROUTED_PROFILE_DIR=""
ROUTED_DEBUG_PORT=""
if SF_DETECTED="$(find_sf_root 2>/dev/null)"; then
  if [[ -f "$SF_DETECTED/scripts/chrome_profiles.py" ]]; then
    if route_env="$(SF_ROOT="$SF_DETECTED" python3 "$SF_DETECTED/scripts/chrome_profiles.py" route feedcontrolbot --format env 2>/dev/null)"; then
      while IFS= read -r rline || [[ -n "$rline" ]]; do
        rline="${rline#export }"
        [[ -z "$rline" || "$rline" == \#* || "$rline" != *=* ]] && continue
        rkey="${rline%%=*}"
        rval="${rline#*=}"
        if (( ${#rval} >= 2 )) && [[ ( "$rval" == \"*\" && "$rval" == *\" ) || ( "$rval" == \'*\' && "$rval" == *\' ) ]]; then
          rval="${rval:1:${#rval}-2}"
        fi
        case "$rkey" in
          SF_ROUTED_PROFILE_DIR) ROUTED_PROFILE_DIR="$rval" ;;
          SF_ROUTED_DEBUG_PORT) ROUTED_DEBUG_PORT="$rval" ;;
        esac
      done <<< "$route_env"
    fi
  fi
  ROUTED_PROFILE_DIR="${ROUTED_PROFILE_DIR:-$SF_DETECTED/shared/chrome-profiles/feedcontrolbot}"
fi

PROFILE_DIR="${CHROME_PROFILE_DIR:-${ROUTED_PROFILE_DIR:-$RUNNER_DIR/.chrome-feedcontrol-profile}}"
DEBUG_PORT="${CHROME_DEBUG_PORT:-${ROUTED_DEBUG_PORT:-9222}}"
CHROME_BIN="${CHROME_BIN:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
START_URL="${1:-https://www.tiktok.com/}"

if [[ ! -x "$CHROME_BIN" ]]; then
  echo "Chrome binary not found or not executable: $CHROME_BIN" >&2
  exit 1
fi

mkdir -p "$PROFILE_DIR"

exec "$CHROME_BIN" \
  --user-data-dir="$PROFILE_DIR" \
  --profile-directory=Default \
  --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port="$DEBUG_PORT" \
  --use-mock-keychain \
  --no-first-run \
  --no-default-browser-check \
  --new-window "$START_URL"
