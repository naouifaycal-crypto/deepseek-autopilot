#!/usr/bin/env sh
# deepseek-autopilot — created by Naoui Fayçal — MIT License
# Install the deepseek-autopilot skill + plugin into a project or globally.
#   sh install.sh            -> ./.opencode  (current project)
#   sh install.sh global     -> ~/.config/opencode
set -eu

scope="${1:-project}"
root="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

if [ "$scope" = "global" ]; then
  base="${HOME}/.config/opencode"
else
  base="$(pwd)/.opencode"
fi

mkdir -p "$base/skills/deepseek-autopilot" "$base/plugins"
cp "$root/skills/deepseek-autopilot/SKILL.md" "$base/skills/deepseek-autopilot/SKILL.md"
cp "$root/plugin/autopilot/index.ts" "$base/plugins/autopilot.ts"

echo "Installed skill + OpenCode V2 plugin into: $base"
echo "Requires OpenCode 2.x (tested on 2.6.0). Restart opencode, then ask for autopilot (e.g. 'autopilot: all tests pass')."
