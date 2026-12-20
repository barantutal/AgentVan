cask "agentvan" do
  arch arm: "arm64", intel: "x64"

  version "0.6.0"
  sha256 arm:   "f1075d882a598d914a001816165de94e406b2eb508e92b3f76550771e8392703",
         intel: "040c449162b85d88f1b212e93b74f781931d2d84d58494aafee7fdb62f02081a"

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
