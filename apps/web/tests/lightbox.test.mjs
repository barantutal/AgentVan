import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { tsImport } from 'tsx/esm/api';

const tsconfig = fileURLToPath(new URL('../tsconfig.json', import.meta.url));
const {
  clampPan,
  computeFitScale,
  isDeliberateBackdropClick,
  pinchScale,
  stepZoom,
  touchDistance,
} = await tsImport('../src/lightboxLogic.ts', {
  parentURL: import.meta.url,
  tsconfig,
});
const { ReplyImageLightbox } = await tsImport('../src/components/ReplyImageLightbox.tsx', {
  parentURL: import.meta.url,
  tsconfig,
});

test('computeFitScale fits large images within 90% of viewport without enlarging tiny images', () => {
  // Large landscape 2000x1000 in 1000x800 stage -> 90% width = 900 -> scale 0.45
  assert.equal(computeFitScale({ width: 1000, height: 800 }, { width: 2000, height: 1000 }), 0.45);
  // Tall portrait 600x2000 in 1000x800 stage -> 90% height = 720 -> scale 0.36
  assert.equal(computeFitScale({ width: 1000, height: 800 }, { width: 600, height: 2000 }), 0.36);
  // Tiny 80x60 image stays at 1 (100%)
  assert.equal(computeFitScale({ width: 1000, height: 800 }, { width: 80, height: 60 }), 1);
});

test('clampPan centers unzoomed images and bounds zoomed panning', () => {
  assert.deepEqual(
    clampPan({ x: 50, y: -40 }, { width: 1000, height: 800 }, { width: 400, height: 300 }, 1),
    { x: 0, y: 0 },
  );
  const clamped = clampPan({ x: 9999, y: -9999 }, { width: 1000, height: 800 }, { width: 1200, height: 1000 }, 2);
  assert.equal(clamped.x, (2400 - 1000) / 2 + 40);
  assert.equal(clamped.y, -((2000 - 800) / 2 + 40));
});

test('stepZoom, pinchScale and deliberate backdrop detection behave predictably', () => {
  assert.ok(stepZoom(1, 'in') > 1);
  assert.ok(stepZoom(1, 'out') < 1);
  assert.equal(stepZoom(100, 'in'), 8);
  assert.equal(stepZoom(0.01, 'out'), 0.25);

  const d1 = touchDistance({ x: 0, y: 0 }, { x: 100, y: 0 });
  const d2 = touchDistance({ x: 0, y: 0 }, { x: 200, y: 0 });
  assert.equal(pinchScale(1, d1, d2), 2);

  assert.equal(isDeliberateBackdropClick(true, true, { x: 10, y: 10 }, { x: 12, y: 13 }), true);
  assert.equal(isDeliberateBackdropClick(true, true, { x: 10, y: 10 }, { x: 40, y: 10 }), false);
  assert.equal(isDeliberateBackdropClick(false, true, { x: 10, y: 10 }, { x: 10, y: 10 }), false);
});

test('ReplyImageLightbox renders accessible modal with position indicator and controls', () => {
  const images = [
    { id: 'img-1', href: './a.png', caption: 'First shot', filename: 'a.png', mime: 'image/png', width: 1200, height: 800, bytes: 12000, status: 'ready' },
    { id: 'img-2', href: './b.png', caption: 'Second shot', filename: 'b.png', mime: 'image/png', width: 400, height: 800, bytes: 8000, status: 'ready' },
  ];
  const html = renderToStaticMarkup(
    createElement(ReplyImageLightbox, {
      images,
      initialIndex: 1,
      imageUrl: (id, opts) => `/api/chats/c1/images/${id}${opts?.download ? '?download=1' : ''}`,
      onClose: () => {},
    }),
  );
  assert.match(html, /role="dialog"/);
  assert.match(html, /aria-modal="true"/);
  assert.match(html, /2 \/ 2/);
  assert.match(html, /Second shot/);
  assert.match(html, /aria-label="Previous image"/);
  assert.match(html, /aria-label="Next image"/);
  assert.match(html, /aria-label="Zoom in"/);
  assert.match(html, /aria-label="Zoom out"/);
  assert.match(html, /aria-label="Download Second shot"/);
  assert.match(html, /aria-label="Close image viewer"/);
});
