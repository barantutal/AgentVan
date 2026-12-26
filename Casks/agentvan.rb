cask "agentvan" do
  arch arm: "arm64", intel: "x64"

  version "1.7.2"
  sha256 arm:   "9daf7935648d91c6928ce411f16a1cd91d7b91478a97295e3ffa2658705be028",
         intel: "88ef57ff03e7701dda5e532a8bc2d085f60dbc940793a1b88b5677677ebd8703"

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
