cask "agentvan" do
  arch arm: "arm64", intel: "x64"

  version "0.3.0"
  sha256 arm:   "e9450a0614b659c5b5ff524017ff00faf7a7831de5b04e98bea7be0b1e864553",
         intel: "76ae226b8ab4e3c1d6ea644fb311b9056cb81e3ff0ac527addccc7655721c0f6"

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
