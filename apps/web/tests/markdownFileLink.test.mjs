import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { tsImport } from 'tsx/esm/api';
import { filePreview, markdownFileLink } from '../src/markdownFileLink.ts';

const { Markdown } = await tsImport('../src/components/Markdown.tsx', {
  parentURL: import.meta.url,
  tsconfig: fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
});
const render = props => renderToStaticMarkup(createElement(Markdown, props));

test('an assistant reply keeps the file link label and the adjacent external link', () => {
  const text = '[Line 3 of this file](/projects/demo/app/(auth)/route.ts:3) and [the site](https://example.org)';
  const html = render({ text, openFile: async () => true });
  assert.match(html, /<button [^>]*title="\/projects\/demo\/app\/\(auth\)\/route.ts:3"[^>]*>Line 3 of this file<\/button>/);
  assert.match(html, /<a href="https:\/\/example.org"[^>]*>the site<\/a>/);
  assert.doesNotMatch(render({ text }), /<button/);
});

test('resolve absolute links to the most specific matching project at a directory boundary', () => {
  const file = markdownFileLink('/projects/demo/app/route.ts:3');
  assert.equal(filePreview(file, '/other'), null);
  assert.equal(filePreview(file, '/projects/dem'), null);
  assert.deepEqual(filePreview(file, '/other', [{ path: '/projects/demo' }, { path: '/projects' }]), {
    kind: 'code', id: '/projects/demo:app/route.ts:3', projectPath: '/projects/demo', relPath: 'app/route.ts', line: 3,
  });
  assert.equal(filePreview(file, '/projects/demo/').relPath, 'app/route.ts');
});

test('relative paths, file URLs, encoded spaces and line anchors keep their location', () => {
  for (const href of ['./src/my%20file.ts#L12-L15', 'src/my%20file.ts:12:8', 'file:///demo/src/my%20file.ts#L12C8']) {
    const preview = filePreview(markdownFileLink(href), '/demo');
    assert.equal(preview.relPath, 'src/my file.ts');
    assert.equal(preview.line, 12);
  }
  assert.equal(filePreview(markdownFileLink('README.md'), '/demo').line, undefined);
  assert.equal(filePreview(markdownFileLink('README.md'), null, [{ path: '/other' }]), null);
});

test('encoded filename characters stay separate from line anchors', () => {
  assert.deepEqual(markdownFileLink('src/notes%23L12'), { path: 'src/notes#L12', line: undefined });
  assert.deepEqual(markdownFileLink('file:///demo/a%3Fb%23L12#L7'), { path: '/demo/a?b#L12', line: 7 });
  assert.equal(markdownFileLink('src/a.ts?raw=1'), null);
  assert.equal(markdownFileLink('src/a.ts#section'), null);
});

test('invalid paths and non-file schemes never become preview buttons', () => {
  for (const href of ['//host/file', 'file://host/file', 'data:text/plain,hello', 'javascript:alert(1)',
    '../file', '/demo/%2e%2e/file', './.git/config', '%00', '%gg', 'src/a.ts:0', 'a.ts:99999999999999999']) {
    assert.equal(markdownFileLink(href), null, href);
    assert.doesNotMatch(render({ text: '[link](' + href + ')', openFile: async () => true }), /<button|<a /);
  }
});
