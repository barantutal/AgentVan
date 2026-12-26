import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { tsImport } from 'tsx/esm/api';
import {
  parseAssistantDirectives,
  parseBlocks,
  parseReplyImageLinks,
  sanitizeDirectivesForRemote,
  selectText,
} from '@agentvan/shared';
import { localFileReference, markdownFileLink } from '../src/markdownFileLink.ts';

const { Markdown } = await tsImport('../src/components/Markdown.tsx', {
  parentURL: import.meta.url,
  tsconfig: fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
});
const render = (props) => renderToStaticMarkup(createElement(Markdown, props));

test('renders Codex file citations as clean clickable links relative to projectPath', () => {
  const text = [
    'İncelediğim mevcut ürün ve altyapı kaynakları aşağıda.',
    '',
    ':codex-file-citation{path="/Users/machome/Documents/GitHub/agentvan/README.md" purpose="source"}',
    '',
    ':codex-file-citation{path="/Users/machome/Documents/GitHub/agentvan/apps/daemon/src/orchestration/service.ts" purpose="source"}',
    '',
    ':codex-file-citation{path="/Users/machome/Documents/GitHub/agentvan/packages/shared/src/index.ts" purpose="source"}',
  ].join('\n');

  const html = render({
    text,
    projectPath: '/Users/machome/Documents/GitHub/agentvan',
    openFile: async () => true,
  });

  assert.doesNotMatch(html, /:codex-file-citation/);
  assert.doesNotMatch(html, /purpose=/);
  assert.match(html, /<button [^>]*title="\/Users\/machome\/Documents\/GitHub\/agentvan\/README\.md"[^>]*><code[^>]*>README\.md<\/code><\/button>/);
  assert.match(html, /<button [^>]*title="\/Users\/machome\/Documents\/GitHub\/agentvan\/apps\/daemon\/src\/orchestration\/service\.ts"[^>]*><code[^>]*>apps\/daemon\/src\/orchestration\/service\.ts<\/code><\/button>/);
  assert.match(html, /<button [^>]*title="\/Users\/machome\/Documents\/GitHub\/agentvan\/packages\/shared\/src\/index\.ts"[^>]*><code[^>]*>packages\/shared\/src\/index\.ts<\/code><\/button>/);

  // Without openFile (e.g. phone/remote), still renders clean labels with no raw syntax or button.
  const readOnlyHtml = render({ text, projectPath: '/Users/machome/Documents/GitHub/agentvan' });
  assert.doesNotMatch(readOnlyHtml, /:codex-file-citation|<button/);
  assert.match(readOnlyHtml, />README\.md</);
  assert.match(readOnlyHtml, />apps\/daemon\/src\/orchestration\/service\.ts</);
});

test('supports line ranges, labels, embedded locations, and lists/tables for file citations', () => {
  const text = [
    '- :codex-file-citation{path="/repo/src/a.ts" start=10 end=20 purpose="source"}',
    '- :codex-file-citation[Custom Label]{path="/repo/src/b.ts" line="42"}',
    '- :codex-file-citation{path="/repo/src/c.ts:7-12"}',
    '- :codex-file-citation{path="/repo/100%done.md" purpose="output"}',
    '',
    '| File | Note |',
    '| --- | --- |',
    '|:codex-file-citation{path="/repo/src/d.ts" line_range_start="3" line_range_end="8"}|checked|',
  ].join('\n');

  const html = render({ text, projectPath: '/repo', openFile: async () => true });
  assert.doesNotMatch(html, /:codex-file-citation/);
  assert.match(html, /title="\/repo\/src\/a\.ts:10"[^>]*><code[^>]*>src\/a\.ts:10-20<\/code>/);
  assert.match(html, /title="\/repo\/src\/b\.ts:42"[^>]*><code[^>]*>Custom Label<\/code>/);
  assert.match(html, /title="\/repo\/src\/c\.ts:7"[^>]*><code[^>]*>src\/c\.ts:7-12<\/code>/);
  assert.match(html, /title="\/repo\/100%done\.md"[^>]*><code[^>]*>100%done\.md<\/code>/);
  assert.match(html, /title="\/repo\/src\/d\.ts:3"[^>]*><code[^>]*>src\/d\.ts:3-8<\/code>/);
});

test('renders code-comment, followup, terminal, web, git, and future codex-* directives safely', () => {
  const text = [
    '::code-comment{title="[P2] Handle \\"empty\\" {input}" body="Avoid looping when `len === 0`." file="/repo/src/foo.ts" start=10 end=11 priority=2}',
    '',
    '- :codex-followup[Design the schema]{prompt="Design the canonical schema for this data model."}',
    '- :codex-terminal-citation{command="npm test" exit_code=1}',
    '- :codex-web-citation[OpenAI Docs]{url="https://platform.openai.com/docs"}',
    '- :codex-web-citation[Bad Link]{url="javascript:alert(1)"}',
    '- ::git-create-pr[Create PR]{branch="fix/directives" title="Fix directives"}',
    '- ::git-push{branch="main"}',
    '- ::automation-update{status="scheduled"}',
    '- ::artifact-template{title="Release checklist" path="/repo/docs/release.md"}',
    '- :codex-symbol-citation{path="/repo/src/parser.ts" start=5}',
  ].join('\n');

  const html = render({ text, projectPath: '/repo', openFile: async () => true });
  assert.doesNotMatch(html, /::code-comment|:codex-followup|:codex-terminal-citation|:codex-web-citation|::git-create-pr|::git-push|::automation-update|::artifact-template|:codex-symbol-citation/);
  assert.match(html, /\[P2\] Handle &quot;empty&quot; \{input\}/);
  assert.match(html, /Avoid looping when <code[^>]*>len === 0<\/code>/);
  assert.match(html, /title="\/repo\/src\/foo\.ts:10"[^>]*><code[^>]*>src\/foo\.ts:10-11<\/code>/);
  assert.match(html, /Design the schema/);
  assert.match(html, /npm test · exit 1/);
  assert.match(html, /<a href="https:\/\/platform\.openai\.com\/docs"[^>]*>OpenAI Docs<\/a>/);
  assert.doesNotMatch(html, /javascript:alert/);
  assert.match(html, /Bad Link/);
  assert.match(html, /Create PR/);
  assert.match(html, /fix\/directives/);
  assert.match(html, /Push branch/);
  assert.match(html, /Automation update/);
  assert.match(html, /Release checklist/);
  assert.match(html, /title="\/repo\/src\/parser\.ts:5"[^>]*><code[^>]*>src\/parser\.ts:5<\/code>/);
});

test('never transforms directives inside code fences, inline code, prose colons, or unsafe file paths', () => {
  const codeAndProse = [
    '```markdown',
    ':codex-file-citation{path="/repo/README.md" purpose="source"}',
    '<proposed_plan>',
    '# Not a real plan',
    '</proposed_plan>',
    '```',
    '',
    'Inline `:codex-file-citation{path="/repo/README.md"}` and CSS `::before` / ::after / std::vector / :smile: / :unknown-tag{a="1"} / ::::codex-file-citation{path="a.ts"}.',
    '',
    ':codex-file-citation{path="../secret.txt"} :codex-file-citation{path="/repo/.git/config"} :codex-file-citation{path="javascript:alert(1)"}',
  ].join('\n');

  const html = render({ text: codeAndProse, projectPath: '/repo', openFile: async () => true });
  assert.match(html, /<pre[^>]*><code[^>]*>:codex-file-citation\{path=&quot;\/repo\/README\.md&quot; purpose=&quot;source&quot;\}/);
  assert.match(html, /&lt;proposed_plan&gt;/);
  assert.match(html, /<code[^>]*>:codex-file-citation\{path=&quot;\/repo\/README\.md&quot;\}<\/code>/);
  assert.match(html, /::after \/ std::vector \/ :smile: \/ :unknown-tag\{a=&quot;1&quot;\} \/ ::::codex-file-citation\{path=&quot;a\.ts&quot;\}/);
  assert.doesNotMatch(html, /<button|<a /);
  assert.equal(localFileReference('../secret.txt'), null);
  assert.equal(localFileReference('/repo/.git/config'), null);
  assert.equal(localFileReference('file://host/a.ts'), null);
});

test('renders <proposed_plan> wrapper cleanly as a structured plan section', () => {
  const text = [
    'Before plan.',
    '',
    '<proposed_plan>',
    '# Implementation Plan',
    '',
    '1. Parse directives',
    '2. Update renderer',
    '',
    '```xml',
    '</proposed_plan>',
    '```',
    '</proposed_plan>',
    '',
    'After plan.',
  ].join('\n');

  const blocks = parseBlocks(text);
  assert.equal(blocks.filter((b) => b.kind === 'plan').length, 1);

  const html = render({ text });
  assert.match(html, /aria-label="Proposed plan"/);
  assert.match(html, /Implementation Plan/);
  assert.match(html, /Parse directives/);
  assert.match(html, /<pre[^>]*><code[^>]*>&lt;\/proposed_plan&gt;<\/code><\/pre>/);
  assert.match(html, /After plan\./);
});

test('supports angle-bracketed destinations, optional titles, and line-range file links', () => {
  assert.deepEqual(markdownFileLink('apps/daemon/src/orchestration/service.ts:10-20'), {
    path: 'apps/daemon/src/orchestration/service.ts',
    line: 10,
  });
  assert.deepEqual(markdownFileLink('src/a.ts:10:5-20:8'), { path: 'src/a.ts', line: 10 });
  assert.deepEqual(markdownFileLink('file:///demo/a.ts#L10C5-L20C8'), { path: '/demo/a.ts', line: 10 });

  const text = [
    '[Report](</repo/my folder/report.md#L5-L9>)',
    '[Docs](https://example.org/docs "Reference docs")',
    '[Service](apps/daemon/src/orchestration/service.ts:10-20 "Service impl")',
  ].join(' · ');
  const html = render({ text, projectPath: '/repo', openFile: async () => true });
  assert.match(html, /<button [^>]*title="\/repo\/my folder\/report\.md:5"[^>]*>Report<\/button>/);
  assert.match(html, /<a href="https:\/\/example\.org\/docs"[^>]*>Docs<\/a>/);
  assert.match(html, /<button [^>]*title="apps\/daemon\/src\/orchestration\/service\.ts:10"[^>]*>Service<\/button>/);
});

test('extracts image candidates from Codex file citations and redacts host paths for remote clients', () => {
  const imgMsg = 'Generated chart: :codex-file-citation{path="/Users/dev/repo/out/chart.png" purpose="output"} and :codex-file-citation{path="/Users/dev/repo/src/a.ts" start=3}';
  const images = parseReplyImageLinks(imgMsg);
  assert.equal(images.length, 1);
  assert.equal(images[0].path, '/Users/dev/repo/out/chart.png');
  assert.equal(images[0].filename, 'chart.png');

  let pendingAt = -1;
  parseReplyImageLinks('Working :codex-file-citation{path="/Users/dev/repo/out/ch', 10, (start) => {
    pendingAt = start;
  });
  assert.equal(pendingAt, 'Working '.length);

  // Remote sanitization strips host roots inside projectPath to relative paths and outside roots to basenames.
  const remoteInput = [
    ':codex-file-citation{path="/Users/dev/repo/apps/web/src/App.tsx" purpose="source"}',
    ':codex-file-citation{path="/Users/dev/other-secret/notes.md" purpose="source"}',
    '::code-comment{title="Bug" body="Check" file="/Users/dev/other-secret/leak.ts" start=4}',
    'trailing :codex-file-citation{path="/Users/dev/secret/partial',
  ].join('\n');
  const sanitized = sanitizeDirectivesForRemote(remoteInput, '/Users/dev/repo');
  assert.doesNotMatch(sanitized, /\/Users\/dev/);
  assert.doesNotMatch(sanitized, /other-secret/);
  assert.match(sanitized, /path="apps\/web\/src\/App\.tsx"/);
  assert.match(sanitized, /path="notes\.md"/);
  assert.match(sanitized, /file="leak\.ts"/);
  assert.ok(sanitized.endsWith('trailing '));

  // Handoff excerpt selection never splits a Codex directive mid-span.
  const longText = `Summary ${':codex-file-citation{path="/repo/apps/daemon/src/orchestration/service.ts" purpose="source"}'} end.`;
  const excerpt = selectText(longText, { budget: 40, mode: 'head' }).text;
  assert.equal(parseAssistantDirectives(excerpt).length, 0);
  assert.doesNotMatch(excerpt, /:codex-file-citation/);
});
