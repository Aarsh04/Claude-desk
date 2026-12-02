# Homebrew cask for a personal tap. To publish:
#   1. Create a public repo named homebrew-tap under your account.
#   2. Copy this file to Casks/claude-desk.rb there and set `version` to the release.
#   3. Users run: brew install --cask Aarsh04/tap/claude-desk
cask "claude-desk" do
  version "0.1.0"
  sha256 :no_check

  url "https://github.com/Aarsh04/Claude-desk/releases/download/v#{version}/Claude.Desk_#{version}_universal.dmg"
  name "Claude Desk"
  desc "Desktop client for Claude with projects, folders and a Claude Code dashboard"
  homepage "https://github.com/Aarsh04/Claude-desk"

  depends_on macos: ">= :big_sur"

  app "Claude Desk.app"

  # The build isn't notarized yet; clear the quarantine flag so it opens without the Gatekeeper prompt.
  postflight do
    system_command "/usr/bin/xattr", args: ["-dr", "com.apple.quarantine", "#{appdir}/Claude Desk.app"]
  end

  zap trash: [
    "~/Library/Application Support/dev.aarsh.claudedesk",
    "~/Library/WebKit/dev.aarsh.claudedesk",
    "~/.claude-desk",
  ]
end
