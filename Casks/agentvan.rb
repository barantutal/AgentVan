cask "agentvan" do
  arch arm: "arm64", intel: "x64"

  version "1.2.1"
  sha256 arm:   "2cb0a1f91cebcf406462fee00fa831ba05669ae9feb0be096c20def12f8af48f",
         intel: "e39e72b2483208c4675f3a83081c7d7dd2b51c4069b1aba1576ad698aaa3f9c0"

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
