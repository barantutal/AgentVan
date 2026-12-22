cask "agentvan" do
  arch arm: "arm64", intel: "x64"

  version "1.0.0"
  sha256 arm:   "099886ce4de833513be8a33f1caf6755e8a4871be175d8390caef5bd6414625f",
         intel: "08e616cd584d51edb09fb4f72f6b42f85ad7d859ced348bdf4912cd81dd393e0"

  url "https://github.com/barantutal/AgentVan/releases/download/v#{version}/AgentVan-#{version}-mac-#{arch}.dmg"
  name "AgentVan"
  desc "Local-first control panel, memory engine, and Git worktree orchestrator for coding agents"
  homepage "https://github.com/barantutal/AgentVan"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on formula: "tmux"
  depends_on macos: ">= :ventura"

  app "AgentVan.app"

  zap trash: [
    "~/.agentvan",
    "~/Library/Application Support/AgentVan",
    "~/Library/Preferences/dev.agentvan.desktop.plist",
  ]
end
