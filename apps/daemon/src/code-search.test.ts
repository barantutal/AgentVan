import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CodePreviewError, readCodePreview } from './code-preview.ts';
import { CodeSearchService } from './code-search.ts';
import { openDb } from './db.ts';
import { ProjectCatalog } from './projects.ts';
import { Store } from './store.ts';

function setupWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'agentvan-code-search-'));
  const repoA = join(root, 'repo-alpha');
  const repoB = join(root, 'plain-beta');
  const outside = join(root, 'outside-secret.txt');
  mkdirSync(join(repoA, 'src'), { recursive: true });
  mkdirSync(join(repoB, 'lib'), { recursive: true });

  writeFileSync(join(repoA, 'src', 'auth.ts'), 'export function verifyToken(token: string) {\n  return token.startsWith("av_");\n}\n');
  writeFileSync(join(repoA, '.env'), 'SECRET_KEY=verifyToken_leaked_env\n');
  writeFileSync(join(repoA, 'src', 'binary.dat'), Buffer.from([0x00, 0x01, 0x76, 0x65, 0x72, 0x69, 0x66, 0x79]));
  writeFileSync(outside, 'TOP_SECRET_OUTSIDE_FILE\n');
  symlinkSync(outside, join(repoA, 'src', 'escape-link.ts'));

  execFileSync('git', ['init', '--quiet'], { cwd: repoA });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'add', 'src/auth.ts'], { cwd: repoA });

  writeFileSync(join(repoB, 'lib', 'helper.ts'), 'export const verifyTokenHelper = () => true;\n');

  const db = openDb(':memory:');
  const store = new Store(db);
  store.saveTerminal({
    id: 't00000001',
    agentKind: 'claude-code',
    cwd: repoA,
    currentSessionId: null,
    createdAt: '2026-12-22T10:00:00.000Z',
    closedAt: null,
    profile: 'lean',
    load: null,
  });
  store.saveTerminal({
    id: 't00000002',
    agentKind: 'claude-code',
    cwd: repoB,
    currentSessionId: null,
    createdAt: '2026-12-21T10:00:00.000Z',
    closedAt: null,
    profile: 'lean',
    load: null,
  });
  const catalog = new ProjectCatalog({ store });
  return {
    root,
    repoA,
    repoB,
    outside,
    catalog,
    cleanup: () => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('code search finds files and matches across git and non-git projects, excludes .env and binaries', async (t) => {
  const ws = setupWorkspace();
  t.after(ws.cleanup);

  const service = new CodeSearchService(ws.catalog);

  // Test across both git-grep and fs engines (and default engine which may be rg).
  for (const forceEngine of [undefined, 'git-grep', 'fs'] as const) {
    const res = await service.search({ query: 'verifyToken', forceEngine });
    assert.equal(res.tooShort, false);
    assert.equal(res.matches.some((m) => m.relPath === 'src/auth.ts' && m.line === 1), true, `engine=${forceEngine ?? 'default'}`);
    assert.equal(res.matches.some((m) => m.relPath === 'lib/helper.ts' && m.line === 1), true, `engine=${forceEngine ?? 'default'}`);
    assert.equal(res.matches.some((m) => m.relPath.includes('.env')), false, '.env must never appear');
    assert.equal(res.matches.some((m) => m.relPath.includes('binary.dat')), false, 'binary must never appear');
  }

  // File name search
  const fileRes = await service.search({ query: 'auth.ts' });
  assert.equal(fileRes.files.some((f) => f.relPath === 'src/auth.ts'), true);

  // Flag-like query must not inject CLI flags
  const flagRes = await service.search({ query: '--pre=sh' });
  assert.equal(flagRes.matches.length, 0);

  // Project scoping restricts results to a single known project
  const scoped = await service.search({ query: 'verifyToken', project: ws.repoB });
  assert.equal(scoped.matches.every((m) => m.projectName === 'plain-beta'), true);
  assert.equal(scoped.matches.length > 0, true);

  // Unknown project returns empty
  const unknown = await service.search({ query: 'verifyToken', project: '/tmp/not-a-known-project' });
  assert.equal(unknown.searchedProjects, 0);
  assert.equal(unknown.matches.length, 0);
});

test('code preview enforces project allowlist, blocks traversal, symlinks, .env, and binary files', async (t) => {
  const ws = setupWorkspace();
  t.after(ws.cleanup);

  const ok = await readCodePreview(ws.catalog, { project: ws.repoA, relPath: 'src/auth.ts', line: 2 });
  assert.equal(ok.startLine, 1);
  assert.equal(ok.lines[0], 'export function verifyToken(token: string) {');

  const bin = await readCodePreview(ws.catalog, { project: ws.repoA, relPath: 'src/binary.dat', line: 1 });
  assert.match(bin.notice ?? '', /Binary/);

  await assert.rejects(
    () => readCodePreview(ws.catalog, { project: '/etc', relPath: 'passwd' }),
    (err: unknown) => err instanceof CodePreviewError && err.status === 404,
  );
  await assert.rejects(
    () => readCodePreview(ws.catalog, { project: ws.repoA, relPath: '../outside-secret.txt' }),
    (err: unknown) => err instanceof CodePreviewError && err.status === 403,
  );
  await assert.rejects(
    () => readCodePreview(ws.catalog, { project: ws.repoA, relPath: 'src/escape-link.ts' }),
    (err: unknown) => err instanceof CodePreviewError && err.status === 403,
  );
  await assert.rejects(
    () => readCodePreview(ws.catalog, { project: ws.repoA, relPath: '.env' }),
    (err: unknown) => err instanceof CodePreviewError && err.status === 403,
  );
});
