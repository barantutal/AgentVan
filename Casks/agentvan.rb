cask "agentvan" do
  arch arm: "arm64", intel: "x64"

  version "1.1.0"
  sha256 arm:   "6da3e241c6dda020784f96fd7c8e59114cadca662ba2eeadb9083cbb09866aa7",
         intel: "25ce597859be7c50100ae67878ca991ee2a3092dd45fa8bf86144d91d44d9f2c"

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
