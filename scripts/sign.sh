#!/usr/bin/env bash
# Sign Context Tree through addons.mozilla.org. A stable version (X.Y.Z) goes to its listing there, and Firefox then updates
# it from there. A preview (X.Y.Z.N) is only signed, as unlisted, and updates from its own update_url.
# Requires AMO API credentials: https://addons.mozilla.org/developers/addon/api/key/
#   node scripts/release.js stamp vX.Y.Z   # main keeps the placeholder version 0.0.0
#   WEB_EXT_API_KEY=user:... WEB_EXT_API_SECRET=... scripts/sign.sh
# Waits up to 15 minutes for approval and downloads the signed .xpi to dist/. Set AMO_APPROVAL_TIMEOUT=0
# (milliseconds) to upload without waiting, then fetch the file later with scripts/amo.js collect.
set -euo pipefail
cd "$(dirname "$0")/.."
# web-ext runs with the AMO secret in its environment, so package-lock.json pins it and every package it needs.
web_ext=scripts/web-ext/node_modules/.bin/web-ext
APPROVAL_TIMEOUT="${AMO_APPROVAL_TIMEOUT:-900000}"
if ! [[ "$APPROVAL_TIMEOUT" =~ ^[0-9]+$ ]]; then
  echo "AMO_APPROVAL_TIMEOUT must be a number of milliseconds." >&2
  exit 2
fi
: "${WEB_EXT_API_KEY:?Set WEB_EXT_API_KEY (AMO JWT issuer)}"
: "${WEB_EXT_API_SECRET:?Set WEB_EXT_API_SECRET (AMO JWT secret)}"
# main keeps the placeholder version; AMO would accept it once and then never again.
if [ "$(node -p 'require("./extension/manifest.json").version')" = "0.0.0" ]; then
  echo "Set the release version first: node scripts/release.js stamp vX.Y.Z" >&2
  exit 1
fi
tag="v$(node -p 'require("./extension/manifest.json").version')"
lint=(--source-dir extension --warnings-as-errors=false)
if [ "$(node scripts/release.js channel "$tag")" = preview ]; then
  lint+=(--self-hosted)
  channel=(--channel unlisted)
else
  metadata="$(mktemp)"
  trap 'rm -f "$metadata"' EXIT
  node scripts/release.js amo-metadata "$tag" >"$metadata"
  channel=(--channel listed --amo-metadata "$metadata")
fi
env -u WEB_EXT_API_KEY -u WEB_EXT_API_SECRET npm --prefix scripts/web-ext ci --ignore-scripts --prefer-offline --no-audit --no-fund
env -u WEB_EXT_API_KEY -u WEB_EXT_API_SECRET "$web_ext" lint "${lint[@]}"
"$web_ext" sign \
  --source-dir extension \
  --artifacts-dir dist \
  "${channel[@]}" \
  --approval-timeout "$APPROVAL_TIMEOUT"
if [ "$APPROVAL_TIMEOUT" != 0 ]; then
  ls -1t dist/*.xpi | head -1
fi
