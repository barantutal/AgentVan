cask "agentvan" do
  arch arm: "arm64", intel: "x64"

  version "1.4.0"
  sha256 arm:   "87c968d9f8dd28582e57a5c2659b5d4e71baf515fe5264b143b9f5387b063bab",
         intel: "e906cc37ce4d2c9349273cfea523becc1a9358d09f295f87c604b46247fc8076"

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
