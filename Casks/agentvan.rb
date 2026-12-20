cask "agentvan" do
  arch arm: "arm64", intel: "x64"

  version "0.5.0"
  sha256 arm:   "01ebab2a47f076d30ebe4cab96badaf4ca6d3e50a0fb61e5f74e7418c04486c1",
         intel: "c56180f17915877ab278153cd60d1fc28b21448f7fa8bfb799bd18b5c3e6cac6"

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
