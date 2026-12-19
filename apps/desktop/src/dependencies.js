// Checks the command-line tools AgentVan runs on and builds an install guide for this OS.
// The desktop app shows the guide (setup.html) before starting the daemon when one is missing.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * @typedef {{ text: string, command?: string, link?: string }} Step
 * @typedef {{
 *   id: string, name: string, purpose: string, required: boolean,
 *   agent?: boolean, found: string | null, version?: string, steps: Step[]
 * }} Dependency
 * @typedef {{
 *   os: string, deps: Dependency[], missing: number,
 *   missingRequired: number, installedAgents: number, needsSetup: boolean,
 *   canContinue: boolean, installAll?: Step
 * }} Report
 */

// Same extra directories the daemon searches (apps/daemon/src/main.ts, memory-store.ts, adapters/claude-code).
const EXTRA_DIRS = {
  tmux: ['/opt/homebrew/bin', '/opt/local/bin', '/usr/local/bin'],
  git: ['/usr/bin', '/opt/homebrew/bin', '/opt/local/bin', '/usr/local/bin'],
  claude: [path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'],
  codex: [path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'],
  gemini: [path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'],
  agy: [path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'],
  curl: ['/usr/bin', '/opt/homebrew/bin', '/usr/local/bin'],
  brew: ['/opt/homebrew/bin', '/usr/local/bin'],
};

const CLAUDE_INSTALL = 'curl -fsSL https://claude.ai/install.sh | bash';
const CLAUDE_DOCS = 'https://code.claude.com/docs/en/setup';
const HOMEBREW_INSTALL = '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"';

/**
 * @param {string} name
 * @param {string | undefined} envPath
 * @param {string[]} extra
 */
function findBin(name, envPath, extra = []) {
  for (const dir of [...(envPath ?? '').split(path.delimiter), ...extra]) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // next directory
    }
  }
  return null;
}

/**
 * @param {string} file
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<string | null>} first line of stdout, or null if the command failed
 */
function run(file, args, env) {
  return new Promise((resolve) => {
    execFile(file, args, { env, timeout: 10_000, encoding: 'utf8' }, (err, stdout) => {
      resolve(err ? null : (stdout.trim().split('\n')[0] ?? ''));
    });
  });
}

/** Package manager of this Linux distribution, from /etc/os-release. */
function linuxDistro() {
  /** @type {Record<string, string>} */
  const info = {};
  try {
    for (const line of fs.readFileSync('/etc/os-release', 'utf8').split('\n')) {
      const m = /^([A-Z_]+)=(.*)$/.exec(line);
      if (m) info[m[1]] = m[2].replace(/^"|"$/g, '');
    }
  } catch {
    // unknown distribution
  }
  const ids = `${info.ID ?? ''} ${info.ID_LIKE ?? ''}`;
  const name = info.PRETTY_NAME || info.NAME || 'Linux';
  /** @type {[RegExp, (pkgs: string) => string][]} */
  const managers = [
    [/\b(debian|ubuntu)\b/, (p) => `sudo apt install -y ${p}`],
    [/\b(fedora|rhel|centos)\b/, (p) => `sudo dnf install -y ${p}`],
    [/\barch\b/, (p) => `sudo pacman -S --needed ${p}`],
    [/\b(suse|opensuse)\b/, (p) => `sudo zypper install -y ${p}`],
    [/\balpine\b/, (p) => `sudo apk add ${p}`],
  ];
  const install = managers.find(([re]) => re.test(ids))?.[1] ?? null;
  return { name, install };
}

/**
 * @param {NodeJS.ProcessEnv} env  the login-shell environment the daemon will get
 * @returns {Promise<Report>}
 */
export async function checkDependencies(env) {
  const mac = process.platform === 'darwin';
  const distro = mac ? null : linuxDistro();
  const find = (/** @type {keyof typeof EXTRA_DIRS} */ name) => findBin(name, env.PATH, EXTRA_DIRS[name]);

  // --- what is installed ---
  const tmux = find('tmux');
  const claude = find('claude');
  const codex = find('codex');
  const gemini = find('gemini');
  const agy = find('agy');
  const curl = find('curl');
  let git = find('git');
  // On macOS /usr/bin/git is a stub until the Command Line Tools are installed; running it
  // would pop up Apple's installer, so the tools are checked instead.
  if (mac && git === '/usr/bin/git' && (await run('/usr/bin/xcode-select', ['-p'], env)) === null) git = null;

  // --- how to install each one on this OS ---
  const onPath = mac ? findBin('brew', env.PATH) : null;
  const brewAt = mac ? find('brew') : null;
  // Right after installing Homebrew it isn't on PATH yet, so the full path is used.
  const brew = onPath ? 'brew' : (brewAt ?? (process.arch === 'arm64' ? '/opt/homebrew/bin/brew' : '/usr/local/bin/brew'));

  /** @param {string} pkg @returns {Step[]} */
  const systemPackage = (pkg) => {
    if (mac) {
      return [
        ...(brewAt ? [] : [{ text: 'Install Homebrew, the macOS package manager:', command: HOMEBREW_INSTALL, link: 'https://brew.sh' }]),
        { text: `Install ${pkg}:`, command: `${brew} install ${pkg}` },
      ];
    }
    if (distro?.install) return [{ text: `Install ${pkg}:`, command: distro.install(pkg) }];
    return [{ text: `Install the ${pkg} package with your distribution's package manager.` }];
  };

  /** @type {Dependency[]} */
  const deps = [
    {
      id: 'tmux',
      name: 'tmux',
      purpose: 'Runs the agent terminals. AgentVan cannot start without it.',
      required: true,
      found: tmux,
      steps: systemPackage('tmux'),
    },
    {
      id: 'claude',
      name: 'Claude Code',
      purpose: 'Coding agent CLI (also powers optional background summaries and memory extraction).',
      required: false,
      agent: true,
      found: claude,
      steps: [
        // The installer is downloaded with curl.
        ...(curl ? [] : [{ text: 'Install curl first (see below).' }]),
        { text: 'Install Claude Code:', command: CLAUDE_INSTALL, link: CLAUDE_DOCS },
        { text: 'Then open a new terminal, run it once and sign in:', command: 'claude' },
      ],
    },
    {
      id: 'codex',
      name: 'OpenAI Codex',
      purpose: 'Coding agent CLI for OpenAI Codex sessions.',
      required: false,
      agent: true,
      found: codex,
      steps: [{ text: 'Install Codex CLI:', command: 'npm install -g @openai/codex' }, { text: 'Sign in:', command: 'codex login' }],
    },
    {
      id: 'gemini',
      name: 'Google Gemini CLI',
      purpose: 'Coding agent CLI for Gemini sessions (works with Google login or a Gemini API key).',
      required: false,
      agent: true,
      found: gemini,
      steps: [
        { text: 'Install Gemini CLI:', command: 'npm install -g @google/gemini-cli' },
        { text: 'Configure your Gemini API key in AgentVan Settings (or export GEMINI_API_KEY).' },
      ],
    },
    {
      id: 'agy',
      name: 'Google Antigravity CLI',
      purpose: 'Coding agent CLI for Antigravity sessions.',
      required: false,
      agent: true,
      found: agy,
      steps: [
        ...(curl ? [] : [{ text: 'Install curl first (see below).' }]),
        { text: 'Install Antigravity CLI:', command: 'curl -fsSL https://antigravity.google/cli/install.sh | bash' },
        { text: 'Run it once to sign in (shares credentials with Antigravity App):', command: 'agy' },
      ],
    },
    {
      id: 'git',
      name: 'git',
      purpose: 'Keeps the history of AgentVan memory and powers Git worktree orchestration.',
      required: false,
      found: git,
      steps: mac
        ? [{ text: "Install Apple's Command Line Tools (includes git):", command: 'xcode-select --install' }]
        : systemPackage('git'),
    },
    {
      id: 'curl',
      name: 'curl',
      purpose: 'Delivers live session status from agent hooks to AgentVan. Without it, status updates rely on transcripts only.',
      required: false,
      found: curl,
      steps: systemPackage('curl'),
    },
  ];

  await Promise.all(
    deps.map(async (dep) => {
      if (!dep.found) return;
      const version = await run(dep.found, [dep.id === 'tmux' ? '-V' : '--version'], env);
      // curl's first line lists every library it was built with; the name and version are enough.
      if (version) dep.version = dep.id === 'curl' ? version.split(' ').slice(0, 2).join(' ') : version;
    }),
  );

  // On Linux the missing system packages can go in a single command.
  const missingPkgs = deps.filter((d) => !d.found && d.id !== 'claude' && d.id !== 'codex' && d.id !== 'gemini' && d.id !== 'agy').map((d) => d.id);
  /** @type {Step | undefined} */
  const installAll =
    !mac && distro?.install && missingPkgs.length > 1
      ? { text: 'Or install them all at once:', command: distro.install(missingPkgs.join(' ')) }
      : undefined;

  const missingRequired = deps.filter((d) => d.required && !d.found).length;
  const installedAgents = deps.filter((d) => d.agent && Boolean(d.found)).length;
  // Show setup only when a required tool (tmux) is missing or no coding agent CLI is installed at all.
  const needsSetup = missingRequired > 0 || installedAgents === 0;

  return {
    os: mac ? ['macOS', macVersion()].filter(Boolean).join(' ') : (distro?.name ?? 'Linux'),
    deps,
    missing: deps.filter((d) => !d.found).length,
    missingRequired,
    installedAgents,
    needsSetup,
    canContinue: missingRequired === 0,
    installAll,
  };
}

/** Marketing version of macOS, e.g. "15.2". */
function macVersion() {
  try {
    const plist = fs.readFileSync('/System/Library/CoreServices/SystemVersion.plist', 'utf8');
    return /<key>ProductVersion<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1] ?? '';
  } catch {
    return '';
  }
}
