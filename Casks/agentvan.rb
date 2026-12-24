cask "agentvan" do
  arch arm: "arm64", intel: "x64"

  version "1.7.0"
  sha256 arm:   "b579034aa5bf969ec279882cfb3ffaf3c4ceddf8549e3a72c275de33584d8eec",
         intel: "d5713d5a86a9cda65757973b3694aac738914e070e458e9c660bfdc5fab01e10"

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
