#!/bin/sh
# Refresh app/src/lib/hotkeys/madness-shared-actions.json, the shared
# keybinding spec (actions every Madness app spells the same way, and the
# reserved keys), from madness-sdk at a pinned commit.
#
#   script/sync-madness-spec.sh [rev]     # default: the rev below
#
# https://github.com/MadnessEngineering/madness-sdk/blob/main/spec/README.md
set -eu
REV="${1:-c5ec2e67adb142ec89717523cb21af6cc428a98e}"
DEST="$(dirname "$0")/../app/src/lib/hotkeys/madness-shared-actions.json"
curl -fsSL "https://raw.githubusercontent.com/MadnessEngineering/madness-sdk/${REV}/spec/shared-actions.json" -o "$DEST"
echo "madness-shared-actions.json <- madness-sdk ${REV}"
