#!/usr/bin/env bash
# Install the latest Claude Desk release on macOS or Linux.
#   curl -fsSL https://raw.githubusercontent.com/Aarsh04/Claude-desk/main/scripts/install.sh | bash
set -euo pipefail
REPO="${CLAUDE_DESK_REPO:-Aarsh04/Claude-desk}"
api="https://api.github.com/repos/$REPO/releases/latest"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT

asset_url() { # $1 = filename regex
  curl -fsSL "$api" | grep -o '"browser_download_url": *"[^"]*"' | cut -d'"' -f4 | grep -E "$1" | head -n1
}

case "$(uname -s)" in
  Darwin)
    url="$(asset_url '_universal\.dmg$')"
    [ -n "$url" ] || { echo "No macOS build found in the latest release of $REPO." >&2; exit 1; }
    echo "Downloading $url"
    curl -fL --progress-bar "$url" -o "$tmp/ClaudeDesk.dmg"
    mnt="$(hdiutil attach -nobrowse -readonly "$tmp/ClaudeDesk.dmg" | awk -F'\t' '/\/Volumes\//{print $NF; exit}')"
    rm -rf "/Applications/Claude Desk.app"
    cp -R "$mnt/Claude Desk.app" /Applications/
    hdiutil detach "$mnt" -quiet || true
    # Downloaded with curl, so no quarantine flag; clear it anyway in case of a re-install.
    xattr -dr com.apple.quarantine "/Applications/Claude Desk.app" 2>/dev/null || true
    echo "Installed to /Applications/Claude Desk.app"
    ;;
  Linux)
    if command -v apt-get >/dev/null && [ "$(uname -m)" = "x86_64" ]; then
      url="$(asset_url '_amd64\.deb$')"
      curl -fL --progress-bar "$url" -o "$tmp/claude-desk.deb"
      sudo apt-get install -y "$tmp/claude-desk.deb"
      echo "Installed. Launch Claude Desk from your app menu."
    else
      url="$(asset_url '_amd64\.AppImage$')"
      [ -n "$url" ] || { echo "No Linux build found in the latest release of $REPO." >&2; exit 1; }
      mkdir -p "$HOME/.local/bin"
      curl -fL --progress-bar "$url" -o "$HOME/.local/bin/claude-desk"
      chmod +x "$HOME/.local/bin/claude-desk"
      echo "Installed to ~/.local/bin/claude-desk"
    fi
    ;;
  *) echo "On Windows, download the .msi from https://github.com/$REPO/releases/latest" >&2; exit 1 ;;
esac

command -v claude >/dev/null || echo "Next: install Claude Code (https://claude.com/claude-code) and run 'claude' once to sign in."
