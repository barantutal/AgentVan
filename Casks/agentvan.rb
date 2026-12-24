cask "agentvan" do
  arch arm: "arm64", intel: "x64"

  version "1.7.1"
  sha256 arm:   "fdaa0abbc9c07fa5e29f666d1a9dfeef641295e95c75da89a9b0954668f604f1",
         intel: "f062e38c75136ad803d7b8634349b3be10a130070888f945ac72a9faba9a1c5d"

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
