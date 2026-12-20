cask "agentvan" do
  arch arm: "arm64", intel: "x64"

  version "0.2.0"
  sha256 arm:   "5a0be25e0330ccf275cec73d9c8129b7cfcaed615a16cd7f7addc4fb7dbee116",
         intel: "afa001701ea98f13798f88af2e907c93e2ca8c0c66517dccb4d5f9379a0c225d"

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
