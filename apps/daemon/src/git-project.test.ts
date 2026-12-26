import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDb } from './db.ts';
import { clearGitProjectCache, defaultProjectRoot, resolveGitProject, resolveLinkedRepoRoot } from './git-project.ts';
import { ProjectCatalog } from './projects.ts';
import { readCodePreview } from './code-preview.ts';
import { CodeSearchService } from './code-search.ts';
import { projectIdentity } from './chat/preferences.ts';
import { SessionService } from './sessions.ts';
import { Store, toSessionDTO } from './store.ts';
import { ChatService } from './chat/service.ts';
import { SearchIndex } from './search.ts';
import { MemoryStore } from './memory-store.ts';
import { UnifiedSearchService } from './unified-search.ts';

function git(cwd: string, args: string[]) {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    stdio: 'pipe',
  });
}

function createRepoWithWorktrees(t: test.TestContext) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentvan-git-project-')));
  t.after(() => {
    clearGitProjectCache();
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const mainRoot = path.join(temp, 'agentvan');
  fs.mkdirSync(mainRoot);
  git(mainRoot, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(mainRoot, 'README.md'), 'main\n');
  git(mainRoot, ['add', '.']);
  git(mainRoot, ['commit', '-m', 'init']);

  const nestedWorktree = path.join(mainRoot, 'work', 'handoff-reliability');
  const siblingWorktree = path.join(temp, 'agentvan-sibling');
  git(mainRoot, ['worktree', 'add', '-b', 'feat/handoff-reliability', nestedWorktree, 'HEAD']);
  git(mainRoot, ['worktree', 'add', '-b', 'feat/sibling', siblingWorktree, 'HEAD']);
  return { temp, mainRoot, nestedWorktree, siblingWorktree };
}

test('resolveGitProject distinguishes main checkout, subdirectories, linked worktrees, and bare repos', (t) => {
  const { temp, mainRoot, nestedWorktree, siblingWorktree } = createRepoWithWorktrees(t);
  const mainSubdir = path.join(mainRoot, 'apps', 'web');
  const wtSubdir = path.join(nestedWorktree, 'apps', 'web');
  fs.mkdirSync(mainSubdir, { recursive: true });
  fs.mkdirSync(wtSubdir, { recursive: true });

  const mainInfo = resolveGitProject(mainRoot);
  assert.deepEqual(mainInfo, {
    checkoutRoot: mainRoot,
    repoRoot: mainRoot,
    isWorktree: false,
    bareMain: false,
    branch: 'main',
  });
  assert.equal(resolveLinkedRepoRoot(mainRoot), null);
  assert.equal(resolveLinkedRepoRoot(mainSubdir), null);
  assert.equal(defaultProjectRoot(mainSubdir), mainSubdir);

  const nestedInfo = resolveGitProject(nestedWorktree);
  assert.deepEqual(nestedInfo, {
    checkoutRoot: nestedWorktree,
    repoRoot: mainRoot,
    isWorktree: true,
    bareMain: false,
    branch: 'feat/handoff-reliability',
  });
  assert.equal(resolveLinkedRepoRoot(nestedWorktree), mainRoot);
  assert.equal(resolveLinkedRepoRoot(wtSubdir), mainRoot);
  assert.equal(defaultProjectRoot(nestedWorktree), mainRoot);

  const siblingInfo = resolveGitProject(siblingWorktree);
  assert.equal(siblingInfo?.isWorktree, true);
  assert.equal(siblingInfo?.repoRoot, mainRoot);
  assert.equal(siblingInfo?.branch, 'feat/sibling');

  // Non-git and missing directories return null.
  assert.equal(resolveGitProject(temp), null);
  assert.equal(resolveGitProject(path.join(temp, 'does-not-exist')), null);

  // Bare repo + linked worktree resolves repoRoot to bare dir with bareMain=true,
  // and does not roll up into the bare `.git` directory for project identity or defaults.
  const bareDir = path.join(temp, 'bare.git');
  git(temp, ['clone', '--bare', mainRoot, bareDir]);
  const bareWt = path.join(temp, 'bare-wt');
  git(bareDir, ['worktree', 'add', '-b', 'feat/bare', bareWt, 'HEAD']);
  const bareInfo = resolveGitProject(bareWt);
  assert.equal(bareInfo?.isWorktree, true);
  assert.equal(bareInfo?.bareMain, true);
  assert.equal(bareInfo?.repoRoot, bareDir);
  assert.equal(bareInfo?.branch, 'feat/bare');
  assert.equal(resolveLinkedRepoRoot(bareWt), null);
  assert.equal(defaultProjectRoot(bareWt), bareWt);

  // Bare hub layout (`hub/.git` with core.bare=true) is also detected as bareMain=true.
  const hubDir = path.join(temp, 'hub');
  const hubBareGit = path.join(hubDir, '.git');
  fs.mkdirSync(hubDir, { recursive: true });
  git(temp, ['clone', '--bare', mainRoot, hubBareGit]);
  const hubWt = path.join(hubDir, 'feature');
  git(hubBareGit, ['worktree', 'add', '-b', 'feat/hub', hubWt, 'HEAD']);
  const hubInfo = resolveGitProject(hubWt);
  assert.equal(hubInfo?.isWorktree, true);
  assert.equal(hubInfo?.bareMain, true);
  assert.equal(hubInfo?.repoRoot, hubBareGit);
  assert.equal(resolveLinkedRepoRoot(hubWt), null);
  assert.equal(defaultProjectRoot(hubWt), hubWt);
});

test('a copied gitfile cannot claim another checkout’s defaults or project identity', t => {
  const { temp, mainRoot, siblingWorktree } = createRepoWithWorktrees(t);
  const copy = path.join(temp, 'copy');
  fs.mkdirSync(copy);
  fs.copyFileSync(path.join(siblingWorktree, '.git'), path.join(copy, '.git'));
  assert.equal(resolveLinkedRepoRoot(copy), null);
  assert.equal(defaultProjectRoot(copy), copy);

  const db = openDb(':memory:');
  const service = new ChatService(db, {}, () => {});
  t.after(() => { service.close(); db.close(); });
  const read = { action: 'read', cwd: siblingWorktree, agent: 'codex' } as const;
  const { projectId } = service.preferences(read);
  fs.unlinkSync(path.join(siblingWorktree, '.git'));
  assert.throws(() => service.preferences({ ...read, action: 'default', mode: 'auto', projectId }));
  assert.equal(service.preferences({ ...read, cwd: mainRoot }).mode, undefined);
});

test('chat defaults are shared with the main project across worktrees while saved rules stay checkout-scoped', (t) => {
  const { mainRoot, nestedWorktree, siblingWorktree } = createRepoWithWorktrees(t);
  const db = openDb(':memory:');
  t.after(() => db.close());

  const calls: Array<{ emit: (event: any) => void }> = [];
  const service = new ChatService(
    db,
    {
      codex: (_chat, _resume, _text, emit) => {
        calls.push({ emit });
        return { interrupt() {}, close() {} };
      },
    },
    () => {},
  );
  t.after(() => service.close());

  // Setting project default on the main repo applies to its linked worktrees.
  const mainPrefs = service.preferences({ action: 'read', cwd: mainRoot, agent: 'codex' });
  // A legacy per-checkout default must not resurface when the shared default is reset.
  db.prepare('INSERT INTO chat_defaults (project, mode) VALUES (?, ?)').run(projectIdentity(siblingWorktree, 'codex'), 'auto');
  assert.equal(mainPrefs.defaultScopePath, undefined);
  service.preferences({ action: 'default', cwd: mainRoot, agent: 'codex', projectId: mainPrefs.projectId, mode: 'accept-edits' });

  const wtPrefs = service.preferences({ action: 'read', cwd: nestedWorktree, agent: 'codex' });
  assert.equal(wtPrefs.mode, 'accept-edits');
  assert.equal(wtPrefs.defaultScopePath, mainRoot);
  assert.notEqual(wtPrefs.projectId, mainPrefs.projectId);
  const phoneChat = service.command({
    action: 'create', agent: 'codex', cwd: siblingWorktree, model: '', turnId: randomUUID(), text: 'phone',
  }, undefined, undefined, 'phone');
  assert.equal(phoneChat.permission, 'ask');
  calls.at(-1)!.emit({ type: 'end' });

  // Updating the default from a worktree updates the shared project default for main and sibling worktrees.
  service.preferences({ action: 'default', cwd: nestedWorktree, agent: 'codex', projectId: wtPrefs.projectId, mode: 'deny-edits' });
  assert.equal(service.preferences({ action: 'read', cwd: mainRoot, agent: 'codex' }).mode, 'deny-edits');
  assert.equal(service.preferences({ action: 'read', cwd: siblingWorktree, agent: 'codex' }).mode, 'deny-edits');

  // New chat in a worktree inherits the project default and persists repoRoot + worktreeBranch.
  const created = service.command({
    action: 'create',
    agent: 'codex',
    cwd: nestedWorktree,
    model: '',
    turnId: randomUUID(),
    text: 'hello worktree',
  });
  assert.equal(created.permission, 'deny-edits');
  assert.equal(created.repoRoot, mainRoot);
  assert.equal(created.worktreeBranch, 'feat/handoff-reliability');
  calls.at(-1)!.emit({ type: 'end' });

  // Resetting the default from main clears it for worktrees too.
  db.prepare("UPDATE chat_defaults SET tool_profile = 'core' WHERE project = ?").run(mainPrefs.projectId);
  service.preferences({ action: 'default', cwd: mainRoot, agent: 'codex', projectId: mainPrefs.projectId, mode: null });
  assert.equal(db.prepare('SELECT tool_profile FROM chat_defaults WHERE project = ?').pluck().get(mainPrefs.projectId), 'core');
  assert.equal(service.preferences({ action: 'read', cwd: nestedWorktree, agent: 'codex' }).mode, undefined);
  assert.equal(service.preferences({ action: 'read', cwd: siblingWorktree, agent: 'codex' }).mode, undefined);

  // Saved approval rules remain strictly scoped to the checkout where they were granted.
  const wtFile = path.join(nestedWorktree, 'README.md');
  const mainFile = path.join(mainRoot, 'README.md');
  const wtChat = service.command({
    action: 'create',
    agent: 'codex',
    cwd: nestedWorktree,
    model: '',
    permission: 'supervised',
    turnId: randomUUID(),
    text: 'edit in worktree',
  });
  const results: boolean[] = [];
  calls.at(-1)!.emit({
    type: 'request',
    request: { tool: 'Edit', id: 'req-wt', path: wtFile, after: 'updated\n' },
    answer: (allow: boolean) => results.push(allow),
  });
  service.command({ action: 'decide', id: wtChat.id, turnId: wtChat.turnId, requestId: 'req-wt', allow: true, grant: 'project' });
  calls.at(-1)!.emit({ type: 'end' });

  assert.equal(service.preferences({ action: 'read', cwd: nestedWorktree, agent: 'codex' }).rules.length, 1);
  assert.equal(service.preferences({ action: 'read', cwd: mainRoot, agent: 'codex' }).rules.length, 0);
  assert.equal(service.preferences({ action: 'read', cwd: siblingWorktree, agent: 'codex' }).rules.length, 0);

  // An edit to README.md in the main checkout must still prompt (not auto-approved by worktree rule).
  const mainChat = service.command({
    action: 'create',
    agent: 'codex',
    cwd: mainRoot,
    model: '',
    permission: 'supervised',
    turnId: randomUUID(),
    text: 'edit in main',
  });
  calls.at(-1)!.emit({
    type: 'request',
    request: { tool: 'Edit', id: 'req-main', path: mainFile, after: 'updated\n' },
    answer: (allow: boolean) => results.push(allow),
  });
  assert.equal(service.pending(mainChat.id)?.id, 'req-main');
  assert.deepEqual(results, [true]);
  calls.at(-1)!.emit({ type: 'end' });
});

test('sessions persist repoRoot, removeProjectHistory covers worktrees, and ProjectCatalog rolls up worktrees while preserving file previews', async (t) => {
  const { mainRoot, nestedWorktree, siblingWorktree } = createRepoWithWorktrees(t);
  fs.writeFileSync(path.join(siblingWorktree, 'only-in-worktree.txt'), 'worktree content\n');

  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = new Store(db);
  const sessions = new SessionService(store);

  const addSession = (id: string, cwd: string, branch: string) => {
    sessions.applyTranscript({
      sessionId: id,
      agentKind: 'claude-code',
      transcriptPath: `/tmp/${id}.jsonl`,
      offset: 10,
      fileModifiedAt: '2026-04-01T10:00:00.000Z',
      summary: {
        title: `Session ${id}`,
        firstPrompt: 'hi',
        lastPrompt: 'hi',
        lastAssistantText: 'ok',
        cwd,
        model: null,
        effort: null,
        gitBranch: branch,
        permissionMode: null,
        messageCount: 2,
        costUsd: null,
        contextTokens: null,
        contextEstimated: false,
        startedAt: '2026-04-01T10:00:00.000Z',
        lastActivityAt: '2026-04-01T10:00:00.000Z',
        lastModelCallAt: null,
        lastIsInterrupt: false,
        lastInterruptAt: null,
      },
    });
  };

  addSession('s-main', mainRoot, 'main');
  addSession('s-nested', nestedWorktree, 'feat/handoff-reliability');
  addSession('s-sibling', siblingWorktree, 'feat/sibling');

  const dtoNested = toSessionDTO(store.getSession('s-nested')!);
  assert.equal(dtoNested.projectCwd, nestedWorktree);
  assert.equal(dtoNested.repoRoot, mainRoot);

  // ProjectCatalog rolls all worktrees into a single parent project entry.
  const catalog = new ProjectCatalog({ store });
  const projects = catalog.list({ existingOnly: true });
  assert.equal(projects.length, 1);
  assert.equal(projects[0]!.path, mainRoot);
  assert.equal(projects[0]!.sessionCount, 3);
  assert.equal(catalog.matchesProject(siblingWorktree, mainRoot), true);

  // File previews in a worktree still read from the worktree directory itself.
  const preview = await readCodePreview(catalog, { project: siblingWorktree, relPath: 'only-in-worktree.txt' });
  assert.match(preview.lines.join('\n'), /worktree content/);
  const code = new CodeSearchService(catalog);
  for (const project of [siblingWorktree, mainRoot, undefined]) {
    const results = await code.search({ project, query: 'worktree content', forceEngine: 'fs' });
    assert.equal(results.matches[0]?.projectPath, siblingWorktree);
    if (project === siblingWorktree) assert.equal(results.searchedProjects, 1);
  }

  // Transcript metadata can correct a provisional worktree location.
  const other = path.join(path.dirname(mainRoot), 'other');
  fs.mkdirSync(other);
  addSession('corrected', siblingWorktree, 'feat/sibling');
  addSession('corrected', other, 'main');
  assert.equal(toSessionDTO(store.getSession('corrected')!).repoRoot, undefined);

  // Persisted repoRoot survives removal of the worktree directory.
  git(mainRoot, ['worktree', 'remove', '--force', nestedWorktree]);
  clearGitProjectCache();
  assert.equal(toSessionDTO(store.getSession('s-nested')!).repoRoot, mainRoot);
  fs.mkdirSync(nestedWorktree);
  catalog.invalidate();
  assert.equal(catalog.resolveFileRoot(nestedWorktree), null, 'a reused folder does not inherit historical access');
  assert.ok(!catalog.searchRoots(mainRoot).some(root => root.path === nestedWorktree));

  // Removing project history via a symlink to mainRoot removes main + linked worktree sessions (even after worktree removal).
  const symlinkMain = path.join(path.dirname(mainRoot), 'agentvan-link');
  fs.mkdirSync(path.join(mainRoot, 'sub'), { recursive: true });
  fs.symlinkSync(mainRoot, symlinkMain);
  assert.equal(catalog.matchesProject(path.join(symlinkMain, 'sub'), mainRoot), true);
  const removed = store.removeProjectHistory(symlinkMain);
  assert.deepEqual(removed.sort(), ['s-main', 's-nested', 's-sibling']);
  catalog.invalidate();
  assert.equal(catalog.resolveFileRoot(siblingWorktree), null, 'transient session cwd is not a file root');
});

test('bare repo worktrees stay checkout-scoped in ChatService and ProjectCatalog, and unified search matches worktree repoRoot and summaries', async (t) => {
  const { temp, mainRoot, siblingWorktree } = createRepoWithWorktrees(t);
  const bareDir = path.join(temp, 'bare.git');
  git(temp, ['clone', '--bare', mainRoot, bareDir]);
  const bareWt = path.join(temp, 'bare-wt');
  git(bareDir, ['worktree', 'add', '-b', 'feat/bare', bareWt, 'HEAD']);

  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = new Store(db);
  const sessions = new SessionService(store);
  const search = new SearchIndex(db);
  const memory = new MemoryStore(path.join(temp, 'memory'));

  const calls: Array<{ emit: (event: any) => void }> = [];
  const chats = new ChatService(
    db,
    {
      codex: (_chat, _resume, _text, emit) => {
        calls.push({ emit });
        return { interrupt() {}, close() {} };
      },
    },
    () => {},
  );
  t.after(() => chats.close());

  const bareChat = chats.command({
    action: 'create',
    agent: 'codex',
    cwd: bareWt,
    model: '',
    turnId: randomUUID(),
    text: 'hello bare worktree',
  });
  calls.at(-1)!.emit({ type: 'end' });
  assert.equal(bareChat.repoRoot, undefined);
  assert.equal(chats.preferences({ action: 'read', cwd: bareWt, agent: 'codex' }).defaultScopePath, undefined);

  const wtChat = chats.command({
    action: 'create',
    agent: 'codex',
    cwd: siblingWorktree,
    model: '',
    turnId: randomUUID(),
    text: 'worktree search check',
  });
  calls.at(-1)!.emit({ type: 'end' });

  sessions.applyTranscript({
    sessionId: 's-wt-summary',
    agentKind: 'claude-code',
    transcriptPath: '/tmp/s-wt-summary.jsonl',
    offset: 10,
    fileModifiedAt: '2026-04-01T10:00:00.000Z',
    summary: {
      title: 'Sibling task',
      firstPrompt: 'check worktree',
      lastPrompt: 'check worktree',
      lastAssistantText: 'done',
      cwd: siblingWorktree,
      model: null,
      effort: null,
      gitBranch: 'feat/sibling',
      permissionMode: null,
      messageCount: 2,
      costUsd: null,
      contextTokens: null,
      contextEstimated: false,
      startedAt: '2026-04-01T10:00:00.000Z',
      lastActivityAt: '2026-04-01T10:00:00.000Z',
      lastModelCallAt: null,
      lastIsInterrupt: false,
      lastInterruptAt: null,
    },
  });
  db.prepare(
    `INSERT INTO episodes (session_id, status, content, created_at, updated_at)
     VALUES (?, 'ready', ?, '2026-04-01T10:00:00.000Z', '2026-04-01T10:00:00.000Z')`,
  ).run(
    's-wt-summary',
    JSON.stringify({
      title: 'Sibling episode',
      goal: 'Uniqueworktreesummarytoken resolved in sibling checkout',
      done: [],
      decisions: [],
      open: [],
      files: [],
    }),
  );

  const catalog = new ProjectCatalog({ store, chats, memory });
  const projects = catalog.list({ existingOnly: true }).map((p) => p.path);
  assert.ok(projects.includes(bareWt), 'bare worktree stays a valid project root');
  assert.ok(!projects.includes(bareDir), 'bare git database directory is never listed as a project');
  assert.ok(projects.includes(mainRoot), 'non-bare worktree rolls up to mainRoot');

  // Remove the worktree directory so persisted repoRoot is exercised in summary search.
  git(mainRoot, ['worktree', 'remove', '--force', siblingWorktree]);
  clearGitProjectCache();
  catalog.invalidate();

  const unified = new UnifiedSearchService({
    catalog,
    store,
    search,
    memory,
    chats: { list: () => chats.list() },
    episodes: {
      list: () => [
        {
          sessionId: 's-wt-summary',
          state: 'ready',
          title: 'Sibling episode',
          updatedAt: '2026-04-01T10:00:00.000Z',
          error: null,
          stale: false,
        },
      ],
    },
  });

  const byBranch = await unified.search({ query: 'feat/sibling', project: mainRoot, domains: ['chat', 'session'] });
  assert.ok(byBranch.chats.some((c) => c.chatId === wtChat.id));
  assert.ok(byBranch.sessions.some((s) => s.sessionId === 's-wt-summary'));

  const bySummary = await unified.search({ query: 'Uniqueworktreesummarytoken', project: mainRoot, domains: ['summary'] });
  assert.equal(bySummary.summaries.length, 1);
  assert.equal(bySummary.summaries[0]!.sessionId, 's-wt-summary');
});
