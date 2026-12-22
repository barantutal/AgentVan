cask "agentvan" do
  arch arm: "arm64", intel: "x64"

  version "1.2.0"
  sha256 arm:   "dd5f4269d8a5275deceead75fbeb10c7bf683ae3f1bd2b1532bdce7120908850",
         intel: "2abb692e78e4d8bd4f3e21202e8f798ffdb6875dcb27a6e0f67fd7e6ae467221"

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
