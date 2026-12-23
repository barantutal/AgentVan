cask "agentvan" do
  arch arm: "arm64", intel: "x64"

  version "1.3.0"
  sha256 arm:   "92c228020d351887dc92c3b8a16092865523f4d0ffd2f94236b1ffec04e39a27",
         intel: "6f293e9312aa71e520157a028a9f314cd1c1d21f929a271b76f33c6edb47ac37"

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
