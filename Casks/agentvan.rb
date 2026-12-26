cask "agentvan" do
  arch arm: "arm64", intel: "x64"

  version "1.8.0"
  sha256 arm:   "def1dbfc4cc1f5d75ac30bf44074115d3a6b0bdb3d22c500d1b61b4280bad681",
         intel: "f74467cb952badb30a9244c8cf90016903bb7b5a9955452ae00532ea19425d8f"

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
