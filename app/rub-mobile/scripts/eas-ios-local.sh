#!/usr/bin/env bash
set -euo pipefail

# Default Rub iOS TestFlight release workflow:
# 1. Build signed .ipa locally via `eas build --local` (uses EAS remote signing
#    credentials, consumes zero EAS Cloud build quota).
# 2. Upload the .ipa to App Store Connect / TestFlight via `eas submit`.
# 3. Always remove temporary keychain/.p12 and build working directories; remove
#    the generated .ipa after a successful upload (kept on failure or --keep-ipa).

PROFILE="production"
BUILD_ONLY=0
KEEP_IPA=0
NON_INTERACTIVE=1

usage() {
  cat <<'EOF'
Usage: scripts/eas-ios-local.sh [options]

Options:
  --profile <name>   EAS build/submit profile (default: production)
  --build-only       Build the signed .ipa locally and skip TestFlight upload
  --keep-ipa         Keep the built .ipa on WD_BLACK after successful upload
  --interactive      Allow interactive EAS prompts (e.g. credential refresh)
  -h, --help         Show this help text
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "Error: --profile requires a value." >&2
        exit 2
      fi
      PROFILE="$2"
      shift 2
      ;;
    --build-only)
      BUILD_ONLY=1
      KEEP_IPA=1
      shift
      ;;
    --keep-ipa)
      KEEP_IPA=1
      shift
      ;;
    --interactive)
      NON_INTERACTIVE=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown option '$1'." >&2
      usage >&2
      exit 2
      ;;
  esac
done

WD_ENV="/Volumes/WD_BLACK/System/Scripts/wd_black_env.sh"
if [[ ! -f "$WD_ENV" ]]; then
  echo "Error: missing WD_BLACK environment script at $WD_ENV" >&2
  exit 1
fi
# shellcheck source=/Volumes/WD_BLACK/System/Scripts/wd_black_env.sh
source "$WD_ENV"
if [[ "${WD_BLACK_MOUNTED:-0}" != "1" ]]; then
  echo "Error: /Volumes/WD_BLACK is not mounted; aborting to protect internal SSD." >&2
  exit 1
fi

export PATH="/opt/homebrew/bin:$PATH"
for tool in eas pod fastlane xcodebuild; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "Error: required tool '$tool' is missing. Install cocoapods/fastlane via Homebrew and eas-cli on WD_BLACK." >&2
    exit 1
  fi
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
RUN_ID="$(date '+%Y%m%dT%H%M%S')-$$"

export FASTLANE_GEM_HOME="/Volumes/WD_BLACK/System/Environments/fastlane-gems"
export FASTLANE_DISABLE_COLORS=1
export FASTLANE_SKIP_UPDATE_CHECK=1
export FASTLANE_OPT_OUT_USAGE=1
export EAS_NO_VCS=1
export EAS_BUILD_NO_EXPO_GO_WARNING=1
export EAS_LOCAL_BUILD_WORKINGDIR="/Volumes/WD_BLACK/System/Temp/eas-local-rub-${RUN_ID}"
export EAS_LOCAL_BUILD_ARTIFACTS_DIR="/Volumes/WD_BLACK/System/Temp/eas-local-rub-artifacts-${RUN_ID}"

WD_TMPDIR="$TMPDIR"
OUT_IPA="/Volumes/WD_BLACK/System/Temp/rub-mobile-${PROFILE}-${RUN_ID}.ipa"
# Keep the tiny ephemeral keychain/.p12 on local APFS for macOS securityd.
KEY_TMP="$(mktemp -d /private/tmp/eas-rub-keychain.XXXXXX)"
chmod 700 "$KEY_TMP"

SUBMIT_OK=0
BUILD_OK=0

cleanup() {
  rm -rf "$KEY_TMP" "$EAS_LOCAL_BUILD_WORKINGDIR" "$EAS_LOCAL_BUILD_ARTIFACTS_DIR"
  if [[ "$BUILD_OK" == "0" || ( "$SUBMIT_OK" == "1" && "$KEEP_IPA" == "0" ) ]]; then
    rm -f "$OUT_IPA"
  elif [[ "$BUILD_OK" == "1" && "$BUILD_ONLY" == "0" && "$SUBMIT_OK" == "0" && -f "$OUT_IPA" ]]; then
    echo "" >&2
    echo "Build succeeded, but TestFlight upload did not finish. Kept IPA at:" >&2
    echo "  $OUT_IPA" >&2
    echo "Retry upload without rebuilding:" >&2
    echo "  eas submit --platform ios --profile $PROFILE --path \"$OUT_IPA\" --wait" >&2
  fi
}
trap cleanup EXIT

mkdir -p "$EAS_LOCAL_BUILD_WORKINGDIR" "$EAS_LOCAL_BUILD_ARTIFACTS_DIR" "$FASTLANE_GEM_HOME"

EAS_FLAGS=()
if [[ "$NON_INTERACTIVE" == "1" ]]; then
  EAS_FLAGS+=(--non-interactive)
fi

cd "$APP_DIR"

echo "==> Building Rub iOS locally (profile=$PROFILE, output=$OUT_IPA)"
TMPDIR="$KEY_TMP" eas build \
  --platform ios \
  --profile "$PROFILE" \
  --local \
  --output "$OUT_IPA" \
  "${EAS_FLAGS[@]}"
BUILD_OK=1
rm -rf "$KEY_TMP"

if [[ "$BUILD_ONLY" == "1" ]]; then
  echo "==> Build complete (--build-only). IPA saved at: $OUT_IPA"
  exit 0
fi

echo "==> Uploading IPA to TestFlight via EAS Submit (profile=$PROFILE)"
TMPDIR="$WD_TMPDIR" eas submit \
  --platform ios \
  --profile "$PROFILE" \
  --path "$OUT_IPA" \
  --wait \
  "${EAS_FLAGS[@]}"
SUBMIT_OK=1

if [[ "$KEEP_IPA" == "1" ]]; then
  echo "==> Upload complete. Kept IPA at: $OUT_IPA"
else
  echo "==> Upload complete. Temporary IPA will be removed on exit."
fi
