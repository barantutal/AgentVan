import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { tsImport } from 'tsx/esm/api';

const tsconfig = fileURLToPath(new URL('../tsconfig.json', import.meta.url));
const { computePreviewBox, segmentTextWithReplyImages } = await tsImport('../src/replyImages.ts', {
  parentURL: import.meta.url,
  tsconfig,
});
const { Markdown } = await tsImport('../src/components/Markdown.tsx', {
  parentURL: import.meta.url,
  tsconfig,
});
const { ReplyImagesProvider } = await tsImport('../src/components/ReplyImageCard.tsx', {
  parentURL: import.meta.url,
  tsconfig,
});

function makeAdapter(refs, overrides = {}) {
  return {
    byItem: { 'item-1': refs },
    loading: false,
    imageUrl: (id, opts) => `/api/chats/chat-1/images/${id}${opts?.download ? '?download=1' : opts?.variant ? `?variant=${opts.variant}` : ''}`,
    importImage: async () => {},
    openViewer: () => {},
    ...overrides,
  };
}

function renderReply(text, refs, options = {}) {
  const adapter = makeAdapter(refs, options.adapter);
  return renderToStaticMarkup(
    createElement(
      ReplyImagesProvider,
      { adapter },
      createElement(Markdown, {
        text,
        terms: options.terms ?? [],
        openFile: async () => true,
        replyImages: {
          itemId: 'item-1',
          refs,
          loading: options.loading ?? false,
          adapter,
        },
      }),
    ),
  );
}

test('computePreviewBox preserves portrait and landscape ratios within 480x360 and never enlarges tiny originals', () => {
  assert.deepEqual(computePreviewBox(1200, 2400), { width: 180, height: 360, aspectRatio: '1200 / 2400' });
  assert.deepEqual(computePreviewBox(1920, 1080), { width: 480, height: 270, aspectRatio: '1920 / 1080' });
  assert.deepEqual(computePreviewBox(64, 48), { width: 64, height: 48, aspectRatio: '64 / 48' });
  assert.deepEqual(computePreviewBox(800, 800), { width: 360, height: 360, aspectRatio: '800 / 800' });
});

test('groups consecutive images in source order and preserves surrounding prose, code links and web links', () => {
  const text = [
    'Review these screenshots:',
    '[Before](screens/before.jpg) [After](screens/after.png)',
    '[Source](src/view.ts:42) · [Website](https://example.org)',
  ].join('\n');

  const refs = [
    { id: 'img-1', href: 'screens/before.jpg', caption: 'Before', filename: 'before.jpg', mime: 'image/jpeg', width: 800, height: 600, bytes: 20480, status: 'ready' },
    { id: 'img-2', href: 'screens/after.png', caption: 'After', filename: 'after.png', mime: 'image/png', width: 390, height: 844, bytes: 32768, status: 'ready' },
  ];

  const segments = segmentTextWithReplyImages(text, refs);
  assert.equal(segments.length, 3);
  assert.equal(segments[0].kind, 'text');
  assert.equal(segments[1].kind, 'gallery');
  assert.equal(segments[1].images.length, 2);
  assert.deepEqual(segments[1].images.map((i) => i.ref.id), ['img-1', 'img-2']);
  assert.equal(segments[2].kind, 'text');

  const html = renderReply(text, refs, { terms: ['before', 'source'] });
  // Exactly one grouped gallery with 2 cards and no duplicates.
  assert.equal((html.match(/data-reply-image-gallery=""/g) ?? []).length, 1);
  assert.match(html, /data-image-count="2"/);
  assert.equal((html.match(/data-reply-image-card=""/g) ?? []).length, 2);
  // Both images lazy-load with contain sizing, dimensions, format, expand and download controls.
  assert.match(html, /loading="lazy"/);
  assert.match(html, /object-contain/);
  assert.match(html, /JPEG · 800 × 600/);
  assert.match(html, /PNG · 390 × 844/);
  assert.match(html, /aria-label="Expand Before"/);
  assert.match(html, /aria-label="Download After"/);
  assert.match(html, /href="\/api\/chats\/chat-1\/images\/img-2\?download=1" download="after\.png"/);
  // Search term highlights survive in both captions and source link labels.
  assert.match(html, /<mark[^>]*>Before<\/mark>/);
  assert.match(html, /<mark[^>]*>Source<\/mark>/);
  // Code link and web link remain intact.
  assert.match(html, /<button [^>]*title="src\/view\.ts:42"/);
  assert.match(html, /<a href="https:\/\/example\.org"/);
});

test('consumes leading ! only for Markdown images, uses filename fallback for empty alt, and never fetches remote images', () => {
  const text = [
    'Done! ![Details](./screens/details.webp)',
    '![](./screens/no-alt.png)',
    '![Remote logo](https://example.org/logo.png)',
    'Inline `![code](./ignored.png)`',
    '```markdown',
    '[fenced](./fenced.png)',
    '```',
  ].join('\n\n');

  const refs = [
    { id: 'img-d', href: './screens/details.webp', caption: 'Details', filename: 'details.webp', mime: 'image/webp', width: 400, height: 300, bytes: 8192, status: 'ready', displayPath: '/proj/screens/details.webp' },
    { id: 'img-n', href: './screens/no-alt.png', caption: '', filename: 'no-alt.png', mime: 'image/png', width: 100, height: 100, bytes: 4096, status: 'ready' },
  ];

  const html = renderReply(text, refs);
  // Prose exclamation mark stays, Markdown image exclamation mark is consumed (no stray '!' before card).
  assert.match(html, /Done!/);
  assert.doesNotMatch(html, /!<figure/);
  // Empty alt text falls back to filename.
  assert.match(html, /alt="no-alt\.png"/);
  assert.match(html, /aria-label="Expand no-alt\.png"/);
  // Remote image stays an external <a> link, never an <img>.
  assert.match(html, /<a href="https:\/\/example\.org\/logo\.png"[^>]*>Remote logo<\/a>/);
  assert.doesNotMatch(html, /<img[^>]*https:\/\/example\.org/);
  // Code examples never become image cards (only 2 cards total).
  assert.equal((html.match(/data-reply-image-card=""/g) ?? []).length, 2);
  // Copy path appears only where displayPath is permitted.
  assert.equal((html.match(/>Copy path<\/button>/g) ?? []).length, 1);
});

test('renders loading, missing, denied, unsupported and oversized states without broken images', () => {
  const text = [
    '[📱 New design](/tmp/example-screen.png)',
    '[Missing](./screens/gone.png)',
    '[Bad](./screens/bad.png)',
    '[Huge](./screens/huge.png)',
  ].join('\n\n');

  // Loading state before metadata resolves: zero <img> tags.
  const loadingHtml = renderReply(text, [], { loading: true });
  assert.doesNotMatch(loadingHtml, /<img/);
  assert.equal((loadingHtml.match(/data-image-status="loading"/g) ?? []).length, 4);

  const refs = [
    { id: 'd1', href: '/tmp/example-screen.png', caption: '📱 New design', filename: 'example-screen.png', status: 'denied', canImport: true, reason: 'Outside authorized folder.' },
    { id: 'm1', href: './screens/gone.png', caption: 'Missing', filename: 'gone.png', status: 'missing', canImport: true, displayPath: '/proj/screens/gone.png', reason: 'Image file not found.' },
    { id: 'u1', href: './screens/bad.png', caption: 'Bad', filename: 'bad.png', status: 'unsupported', reason: 'Unsupported image format.' },
    { id: 'o1', href: './screens/huge.png', caption: 'Huge', filename: 'huge.png', status: 'oversized', reason: 'Exceeds 16 MiB limit.' },
  ];

  const html = renderReply(text, refs);
  assert.doesNotMatch(html, /<img/, 'unavailable states must not render broken img elements');
  assert.match(html, /data-image-status="denied"/);
  assert.match(html, /data-image-status="missing"/);
  assert.match(html, /data-image-status="unsupported"/);
  assert.match(html, /data-image-status="oversized"/);
  // Denied path must NOT leak /tmp/example-screen.png as a copyable displayPath.
  assert.doesNotMatch(html, /\/tmp\/example-screen\.png/);
  // Missing project file MAY show its authorized displayPath and Copy path.
  assert.match(html, /\/proj\/screens\/gone\.png/);
  // Import button offered only for canImport refs (denied + missing = 2).
  assert.equal((html.match(/Import image…/g) ?? []).length, 2);

  // When loading has completed (loading: false) without a matching ref (e.g. failed metadata request),
  // render an unavailable fallback card rather than getting stuck in data-image-status="loading".
  const settledWithoutRef = renderReply('[Unresolved](./screens/missing-meta.png)', [], { loading: false });
  assert.doesNotMatch(settledWithoutRef, /data-image-status="loading"/);
  assert.match(settledWithoutRef, /data-image-status="missing"/);
  assert.doesNotMatch(settledWithoutRef, /<img/);
});

test('renders inline image cards inside Markdown tables and headings and preserves per-occurrence captions for repeated hrefs', () => {
  const text = [
    '## [📱 Header preview](./screens/header.png)',
    '',
    '| Before | After | Code |',
    '| --- | --- | --- |',
    '| ![](./screens/shared.png) | [Zoomed detail](./screens/shared.png) | [View](src/app.ts:12) |',
  ].join('\n');

  const refs = [
    { id: 'h1', href: './screens/header.png', caption: '📱 Header preview', filename: 'header.png', mime: 'image/png', width: 400, height: 240, bytes: 8192, status: 'ready' },
    { id: 's1', href: './screens/shared.png', caption: '', filename: 'shared.png', mime: 'image/png', width: 320, height: 200, bytes: 4096, status: 'ready' },
  ];

  const html = renderReply(text, refs);
  // All 3 image occurrences (heading + 2 table cells) render as ready image cards, never text-only FileLinks.
  assert.equal((html.match(/data-reply-image-card=""/g) ?? []).length, 3);
  assert.equal((html.match(/data-image-status="ready"/g) ?? []).length, 3);
  // First table occurrence had empty alt -> falls back to filename; second occurrence preserves its own caption!
  assert.match(html, /aria-label="Expand shared\.png"/);
  assert.match(html, /aria-label="Expand Zoomed detail"/);
  // Code link inside the same table stays a FileLink button.
  assert.match(html, /<button [^>]*title="src\/app\.ts:12"/);
});
