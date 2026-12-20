cask "agentvan" do
  arch arm: "arm64", intel: "x64"

  version "0.4.0"
  sha256 arm:   "518b02ae22d8b0a21d3959d9b6886a68a649c79351c030a1064ee9251bb17bda",
         intel: "649806c4e564a316169d6428a7ab41c484b36effcc20d44894fd0bb6584eb026"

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
