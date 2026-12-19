cask "agentvan" do
  arch arm: "arm64", intel: "x64"

  version "0.1.0"
  sha256 arm:   "aab4906645f94fd9ac4b689171a36be6a7d04b7b697d46075177cad74c0864e4",
         intel: "38d6549e9f6559687eb48926d97efdfee9cbfb0a225617c24b08695f8ab6e4d7"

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
