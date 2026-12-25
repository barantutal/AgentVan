'use strict';
const { app, BrowserWindow } = require('electron');

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const [baseUrl, token, chatId, failFilePath] = args;
if (!baseUrl || !token || !chatId) {
  console.error('Usage: electron electron-browser-check.cjs <baseUrl> <token> <chatId> [failFilePath]');
  process.exit(2);
}

const fs = require('node:fs');

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 900,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const errors = [];
  win.webContents.on('console-message', (details) => {
    if (details.level === 'error') errors.push(`console-error: ${details.message}`);
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    errors.push(`renderer-gone: ${details.reason}`);
  });

  try {
    // 1. Authenticate via the real /auth bootstrap route, then open the seeded chat directly.
    await win.loadURL(`${baseUrl}/auth?token=${encodeURIComponent(token)}`);
    await win.webContents.executeJavaScript(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 15000;
        function poll() {
          const chatBtn = Array.from(document.querySelectorAll('button')).find((b) =>
            (b.textContent || '').includes('Image preview browser check')
          );
          if (chatBtn) {
            chatBtn.click();
            resolve(true);
            return;
          }
          if (Date.now() > deadline) return reject(new Error('Seeded chat button not found in sidebar'));
          setTimeout(poll, 100);
        }
        poll();
      });
    `);

    // 2. Wait for inline image cards to resolve and decode.
    const layoutMetrics = await win.webContents.executeJavaScript(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 15000;
        function poll() {
          const cards = Array.from(document.querySelectorAll('[data-reply-image-card]'));
          const readyImgs = Array.from(document.querySelectorAll('[data-reply-image-card][data-image-status="ready"] img'));
          const allLoaded = readyImgs.length >= 4 && readyImgs.every((img) => img.complete && img.naturalWidth > 0);
          if (cards.length >= 6 && allLoaded) {
            const byStatus = {};
            for (const c of cards) {
              const s = c.getAttribute('data-image-status');
              byStatus[s] = (byStatus[s] || 0) + 1;
            }
            const imgBoxes = readyImgs.map((img) => {
              const r = img.getBoundingClientRect();
              return {
                alt: img.alt,
                naturalWidth: img.naturalWidth,
                naturalHeight: img.naturalHeight,
                renderWidth: Math.round(r.width),
                renderHeight: Math.round(r.height),
              };
            });
            const galleries = Array.from(document.querySelectorAll('[data-reply-image-gallery]')).map((g) => ({
              count: Number(g.getAttribute('data-image-count')),
              overflowX: g.scrollWidth > g.clientWidth + 2,
            }));
            const brokenImgs = Array.from(document.querySelectorAll('[data-image-status="missing"] img, [data-image-status="denied"] img')).length;
            const hasCodeBtn = Boolean(document.querySelector('button[title="src/view.ts:42"]'));
            const hasWebLink = Boolean(document.querySelector('a[href="https://example.org"]'));
            const hasRemoteImg = Boolean(document.querySelector('img[src^="https://"]'));
            resolve({ cardCount: cards.length, byStatus, imgBoxes, galleries, brokenImgs, hasCodeBtn, hasWebLink, hasRemoteImg });
            return;
          }
          if (Date.now() > deadline) {
            return reject(new Error('Timed out waiting for reply image cards: ' + cards.length + ' cards, ' + readyImgs.length + ' imgs'));
          }
          setTimeout(poll, 100);
        }
        poll();
      });
    `);

    // 3. Test both Dark and Light themes + full Lightbox interaction cycle (focus, keyboard, wheel, drag, touch, download, scroll & draft preservation).
    const interactionResults = await win.webContents.executeJavaScript(`
      (async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const assert = (cond, msg) => { if (!cond) throw new Error('Assertion failed: ' + msg); };

        // Check both themes apply cleanly.
        const themeChecks = [];
        for (const theme of ['dark', 'light']) {
          document.documentElement.dataset.theme = theme;
          await wait(30);
          const bg = getComputedStyle(document.body).backgroundColor;
          themeChecks.push({ theme, bg });
        }

        // Type an unsent draft in the composer and scroll the conversation to a mid-point.
        const textarea = document.querySelector('textarea');
        assert(textarea, 'Composer textarea must exist');
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(textarea, 'Unsent draft must survive lightbox');
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(50);

        const scroller = Array.from(document.querySelectorAll('div')).find((d) =>
          d.className.includes('overflow-y-auto') && d.scrollHeight > d.clientHeight + 20 && d.querySelector('[data-reply-image-card]')
        );
        assert(scroller, 'Conversation scroller must exist');
        scroller.scrollTop = Math.max(40, Math.floor((scroller.scrollHeight - scroller.clientHeight) / 2));
        await wait(50);
        const scrollBefore = scroller.scrollTop;

        // Attach a spy listener to detect whether conflicting shortcuts leak out of the lightbox.
        let leakedShortcut = false;
        const shortcutSpy = (e) => {
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') leakedShortcut = true;
        };
        window.addEventListener('keydown', shortcutSpy);

        // Open the lightbox via the first ready card's Expand button.
        const triggerBtn = document.querySelector('[data-reply-image-card][data-image-status="ready"] button[aria-label^="Expand"]');
        assert(triggerBtn, 'Expand trigger button must exist');
        triggerBtn.focus();
        triggerBtn.click();
        await wait(120);

        const dialog = document.querySelector('[data-reply-image-lightbox]');
        assert(dialog && dialog.getAttribute('role') === 'dialog' && dialog.getAttribute('aria-modal') === 'true', 'Accessible dialog must open');
        assert(dialog.contains(document.activeElement), 'Focus must move inside lightbox dialog');
        assert(document.body.style.overflow === 'hidden', 'Background scroll must be locked');

        // Verify initial image fits within 90% of viewport.
        const lbImg = dialog.querySelector('img');
        assert(lbImg, 'Lightbox full-size img must exist');
        const imgRect = lbImg.getBoundingClientRect();
        assert(imgRect.width <= window.innerWidth * 0.92 && imgRect.height <= window.innerHeight * 0.92,
          'Initial lightbox image must fit within 90% of viewport: ' + imgRect.width + 'x' + imgRect.height);

        // Verify position indicator (e.g., 1 / 4).
        const posEl = dialog.querySelector('[data-lightbox-position]');
        assert(posEl && /^1 \\/ [4-9]$/.test(posEl.textContent.trim()), 'Position indicator expected 1 / N, got ' + posEl?.textContent);

        // Verify conflicting Cmd/Ctrl+F shortcut is suspended (neither FindBar nor page listeners trigger).
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, ctrlKey: true, bubbles: true, cancelable: true }));
        await wait(30);
        assert(!leakedShortcut, 'Conflicting Cmd/Ctrl+F shortcut must be suspended while lightbox is open');
        assert(!document.querySelector('input[aria-label*="Find"]'), 'FindBar must not open while lightbox is open');

        // Verify focus trap keeps Tab inside dialog.
        for (let i = 0; i < 15; i++) {
          const ev = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
          document.activeElement.dispatchEvent(ev);
          assert(dialog.contains(document.activeElement), 'Focus must remain inside dialog during Tab cycling');
        }

        // Verify zoom in via keyboard '+', wheel zoom, and 100% ('1') + Fit ('0').
        const readZoom = () => parseInt(dialog.querySelector('[data-lightbox-zoom]').textContent, 10);
        const initialZoom = readZoom();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true }));
        await wait(30);
        const zoomedIn = readZoom();
        assert(zoomedIn > initialZoom, 'Zoom in (+) must increase zoom: ' + initialZoom + ' -> ' + zoomedIn);

        const stage = dialog.querySelector('[data-lightbox-stage]');
        stage.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
        await wait(30);
        const wheelZoomed = readZoom();
        assert(wheelZoomed > zoomedIn, 'Wheel up must zoom in further: ' + zoomedIn + ' -> ' + wheelZoomed);

        // Zoom in to 200%+ so panning is guaranteed active, then drag to pan and release over backdrop without closing.
        for (let k = 0; k < 4; k++) {
          window.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true }));
        }
        await wait(30);
        const canvas = dialog.querySelector('[data-lightbox-canvas]');
        const imgTarget = dialog.querySelector('img');
        imgTarget.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1, clientX: 500, clientY: 400, bubbles: true }));
        stage.dispatchEvent(new PointerEvent('pointermove', { button: 0, pointerId: 1, clientX: 580, clientY: 440, bubbles: true }));
        stage.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 1, clientX: 580, clientY: 440, bubbles: true }));
        await wait(30);
        const transformAfterPan = canvas.style.transform;
        assert(transformAfterPan !== 'translate3d(0px, 0px, 0)' && transformAfterPan !== '', 'Dragging zoomed image must pan: ' + transformAfterPan);
        assert(Boolean(document.querySelector('[data-reply-image-lightbox]')), 'Releasing drag on stage must not close lightbox');

        // Verify touch pinch-to-zoom increases zoom.
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true, cancelable: true }));
        await wait(30);
        const fitZoom = readZoom();
        const t1Start = new Touch({ identifier: 1, target: stage, clientX: 400, clientY: 400 });
        const t2Start = new Touch({ identifier: 2, target: stage, clientX: 500, clientY: 400 });
        stage.dispatchEvent(new TouchEvent('touchstart', { touches: [t1Start, t2Start], targetTouches: [t1Start, t2Start], changedTouches: [t1Start, t2Start], bubbles: true, cancelable: true }));
        const t1Move = new Touch({ identifier: 1, target: stage, clientX: 350, clientY: 400 });
        const t2Move = new Touch({ identifier: 2, target: stage, clientX: 550, clientY: 400 });
        stage.dispatchEvent(new TouchEvent('touchmove', { touches: [t1Move, t2Move], targetTouches: [t1Move, t2Move], changedTouches: [t1Move, t2Move], bubbles: true, cancelable: true }));
        stage.dispatchEvent(new TouchEvent('touchend', { touches: [], targetTouches: [], changedTouches: [t1Move, t2Move], bubbles: true, cancelable: true }));
        await wait(30);
        const pinchZoomed = readZoom();
        assert(pinchZoomed > fitZoom, 'Touch pinch must zoom in: ' + fitZoom + ' -> ' + pinchZoomed);

        // Switch image via ArrowRight -> position becomes 2 / N and zoom/pan reset!
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
        await wait(80);
        const posAfterNext = dialog.querySelector('[data-lightbox-position]').textContent.trim();
        assert(posAfterNext.startsWith('2 / '), 'ArrowRight must advance to image 2, got ' + posAfterNext);
        const panReset = dialog.querySelector('[data-lightbox-canvas]').style.transform;
        assert(panReset === 'translate3d(0px, 0px, 0px)' || panReset === 'translate3d(0px, 0px, 0)', 'Switching image must reset pan: ' + panReset);

        // Verify download endpoint returns attachment with verified image bytes.
        const dlLink = dialog.querySelector('a[download]');
        assert(dlLink, 'Download link must exist in lightbox');
        const dlResp = await fetch(dlLink.href, { credentials: 'same-origin' });
        assert(dlResp.ok, 'Download fetch must succeed');
        const dlDisp = dlResp.headers.get('content-disposition') || '';
        const dlBytes = (await dlResp.arrayBuffer()).byteLength;
        assert(dlDisp.startsWith('attachment;'), 'Download must set attachment Content-Disposition');
        assert(dlBytes > 0, 'Downloaded file must have bytes');

        // Close via Escape -> restores focus, body scroll, conversation scrollTop, and unsent draft!
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await wait(80);
        assert(!document.querySelector('[data-reply-image-lightbox]'), 'Escape must close lightbox');
        assert(document.activeElement === triggerBtn, 'Closing must restore focus to trigger button');
        assert(document.body.style.overflow !== 'hidden', 'Background scroll must be restored');
        assert(Math.abs(scroller.scrollTop - scrollBefore) <= 2, 'Conversation scroll position must stay intact: ' + scrollBefore + ' vs ' + scroller.scrollTop);
        assert(textarea.value === 'Unsent draft must survive lightbox', 'Unsent composer draft must be preserved');

        // Re-open and close via deliberate backdrop click.
        triggerBtn.click();
        await wait(80);
        const stage2 = document.querySelector('[data-lightbox-stage]');
        stage2.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 2, clientX: 20, clientY: 20, bubbles: true }));
        stage2.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 2, clientX: 20, clientY: 20, bubbles: true }));
        await wait(80);
        assert(!document.querySelector('[data-reply-image-lightbox]'), 'Deliberate backdrop click must close lightbox');

        window.removeEventListener('keydown', shortcutSpy);
        return {
          themeChecks,
          initialZoom,
          zoomedIn,
          wheelZoomed,
          pinchZoomed,
          transformAfterPan,
          posAfterNext,
          dlDisp,
          dlBytes,
          scrollPreserved: Math.abs(scroller.scrollTop - scrollBefore) <= 2,
          draftPreserved: textarea.value === 'Unsent draft must survive lightbox',
        };
      })();
    `);

    // 4. Verify narrow mobile viewport (390x844) renders cards without horizontal overflow.
    win.setContentSize(390, 844);
    const narrowOverflow = await win.webContents.executeJavaScript(`
      (async () => {
        await new Promise((r) => setTimeout(r, 80));
        const cards = Array.from(document.querySelectorAll('[data-reply-image-card]'));
        const overflowing = cards.filter((c) => c.getBoundingClientRect().width > window.innerWidth + 1).length;
        return { viewportWidth: window.innerWidth, cardCount: cards.length, overflowing };
      })();
    `);
    win.setContentSize(1280, 900);

    // 5. Delete the last image's source file right before expanding it to test the failed full-size load state!
    let failedLoadVerified = false;
    if (failFilePath && fs.existsSync(failFilePath)) {
      fs.unlinkSync(failFilePath);
      failedLoadVerified = await win.webContents.executeJavaScript(`
        (async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const btns = Array.from(document.querySelectorAll('[data-reply-image-card][data-image-status="ready"] button[aria-label^="Expand"]'));
          const lastBtn = btns[btns.length - 1];
          lastBtn.click();
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            if (document.querySelector('[data-lightbox-error]')) {
              window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
              await wait(40);
              return true;
            }
            await wait(50);
          }
          return false;
        })();
      `);
    }

    if (errors.length) {
      throw new Error('Browser console/process errors: ' + errors.join('; '));
    }
    if (!failedLoadVerified && failFilePath) {
      throw new Error('Failed full-size load alert did not render');
    }
    if (narrowOverflow.overflowing > 0) {
      throw new Error('Narrow viewport card overflow detected: ' + JSON.stringify(narrowOverflow));
    }

    console.log(JSON.stringify({ ok: true, layoutMetrics, interactionResults, narrowOverflow, failedLoadVerified }, null, 2));
    win.destroy();
    app.exit(0);
  } catch (err) {
    console.error(err);
    win.destroy();
    app.exit(1);
  }
});
