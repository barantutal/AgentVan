import assert from 'node:assert/strict';
import test from 'node:test';
import { CHAT_BYTE_LIMIT, CHAT_TEXT_LIMIT, CHAT_UPLOAD_FILE_LIMIT } from '@agentvan/shared';
import {
  detectExternalPathHint,
  formatAttachmentSize,
  isPathMismatch,
  replacePathWithAttachmentLabel,
  supportsExternalUploads,
  uploadDraftFilesForTurn,
  validateAndPartitionChatFiles,
} from '../src/chatExternalFiles.ts';
import { chatDrop } from '../src/chatTools.ts';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

test('detectExternalPathHint recognizes standalone external paths with spaces and Unicode using text alone', () => {
  const cwd = '/Users/demo/projects/app';

  // Simple POSIX path + remaining prompt.
  const simple = detectExternalPathHint('/Users/demo/Downloads/report-2026.csv Please make an Excel workbook.', cwd);
  assert.ok(simple);
  assert.equal(simple.raw, '/Users/demo/Downloads/report-2026.csv');
  assert.equal(simple.expectedName, 'report-2026.csv');

  // Quoted path with spaces and Unicode.
  const quoted = detectExternalPathHint('Turn "/Users/demo/Downloads/Q4 Report — Özet.csv" into an xlsx workbook', cwd);
  assert.ok(quoted);
  assert.equal(quoted.raw, '"/Users/demo/Downloads/Q4 Report — Özet.csv"');
  assert.equal(quoted.expectedName, 'Q4 Report — Özet.csv');

  // Shell-escaped path with spaces.
  const escaped = detectExternalPathHint('/Users/demo/Downloads/Monthly\\ Sales\\ 2026.txt\nSummarize totals', cwd);
  assert.ok(escaped);
  assert.equal(escaped.expectedName, 'Monthly Sales 2026.txt');

  // Unquoted path with spaces & Unicode on its own line.
  const unquotedSpaced = detectExternalPathHint('/Users/demo/Downloads/Q4 Report — Özet.csv\nGenerate Excel', cwd);
  assert.ok(unquotedSpaced);
  assert.equal(unquotedSpaced.expectedName, 'Q4 Report — Özet.csv');

  // Home tilde path.
  const homePath = detectExternalPathHint('~/Downloads/server-events.log find errors', cwd);
  assert.ok(homePath);
  assert.equal(homePath.expectedName, 'server-events.log');

  // Windows path with spaces.
  const winPath = detectExternalPathHint('C:\\Users\\demo\\Downloads\\Sales Report.csv convert to xlsx', cwd);
  assert.ok(winPath);
  assert.equal(winPath.expectedName, 'Sales Report.csv');
});

test('detectExternalPathHint ignores project-internal paths, assistant quotes, URLs, mentions, and slash commands', () => {
  const cwd = '/Users/demo/projects/app';
  assert.equal(detectExternalPathHint('/Users/demo/projects/app/src/report.csv inspect', cwd), null);
  assert.equal(detectExternalPathHint('> /Users/demo/Downloads/from-assistant.csv\nExplain this quote', cwd), null);
  assert.equal(detectExternalPathHint('See https://example.com/files/report.csv for details', cwd), null);
  assert.equal(detectExternalPathHint('Check @/Users/demo/Downloads/folder.csv', cwd), null);
  assert.equal(detectExternalPathHint('/compact keep summary', cwd), null);
  assert.equal(detectExternalPathHint('/goal finish tasks', cwd), null);
  assert.equal(detectExternalPathHint('Call /api/chat-uploads/test.txt endpoint', cwd), null);
  assert.equal(detectExternalPathHint('Plain message without paths', cwd), null);
});

test('mismatch detection and path-to-label replacement preserve surrounding prompt and normalize Unicode', () => {
  const draft = 'Please analyze "/Users/demo/Downloads/Q4 Report — Özet.csv" and build a workbook.';
  const hint = detectExternalPathHint(draft, '/Users/demo/projects/app');
  assert.ok(hint);

  // NFD vs NFC same filename is not a mismatch.
  assert.equal(isPathMismatch('O\u0308zet.csv', '\u00D6zet.csv'), false);
  assert.equal(isPathMismatch(hint.expectedName, 'Q4 Report — Özet.csv'), false);
  assert.equal(isPathMismatch(hint.expectedName, 'different-file.csv'), true);

  // Replacement preserves prompt before and after the matched path.
  assert.equal(
    replacePathWithAttachmentLabel(draft, hint, 'Q4 Report — Özet.csv'),
    'Please analyze [attached file: Q4 Report — Özet.csv] and build a workbook.',
  );
  assert.equal(
    replacePathWithAttachmentLabel(draft, hint, 'different-file.csv'),
    'Please analyze [attached file: different-file.csv] and build a workbook.',
  );
});

test('validateAndPartitionChatFiles routes small files inline, stages 1.85 MB UTF-8 for Claude, and blocks unsupported targets', async () => {
  // Small UTF-8 text stays inline (compatible across all providers).
  const smallText = new File(['hello world\n'], 'note.txt', { type: 'text/plain' });
  const smallImage = new File([PNG_BYTES], 'shot.png', { type: 'image/png' });
  const smallResult = await validateAndPartitionChatFiles([], [], [smallText, smallImage], { allowLargeText: false });
  assert.equal(smallResult.inline.length, 2);
  assert.equal(smallResult.uploads.length, 0);

  // 1,850,534-byte UTF-8 report stages as upload when allowLargeText is true.
  const reportBytes = new Uint8Array(1_850_534).fill(0x61);
  const bigReport = new File([reportBytes], 'report-185mb.csv', { type: 'text/csv' });
  const staged = await validateAndPartitionChatFiles([], [], [bigReport], { allowLargeText: true });
  assert.equal(staged.inline.length, 0);
  assert.equal(staged.uploads.length, 1);
  assert.equal(staged.uploads[0].name, 'report-185mb.csv');
  assert.equal(staged.uploads[0].bytes, 1_850_534);
  assert.equal(staged.uploads[0].mime, 'text/csv');
  assert.equal(formatAttachmentSize(1_850_534), '1.76 MiB');

  // Unsupported target (Codex/Antigravity/origin) rejects large text cleanly.
  await assert.rejects(
    validateAndPartitionChatFiles([], [], [bigReport], { allowLargeText: false }),
    /local Claude Chat only/,
  );

  // Invalid UTF-8 and binary files are rejected before Send.
  const invalidUtf8 = new File([new Uint8Array([0xff, 0xfe, 0x61])], 'bad.txt');
  await assert.rejects(
    validateAndPartitionChatFiles([], [], [invalidUtf8], { allowLargeText: true }),
    /UTF-8 text/,
  );
  const nulBinary = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00])], 'book.xlsx');
  await assert.rejects(
    validateAndPartitionChatFiles([], [], [nulBinary], { allowLargeText: true }),
    /UTF-8 text/,
  );

  // File over 20 MiB rejected.
  const huge = new File([new Uint8Array(CHAT_UPLOAD_FILE_LIMIT + 1).fill(0x61)], 'huge.txt');
  await assert.rejects(
    validateAndPartitionChatFiles([], [], [huge], { allowLargeText: true }),
    /20 MiB/,
  );

  // Mixed inline + upload respects 4-file cap and 20 MiB combined cap.
  const twoInline = smallResult.inline;
  const twoUploads = [staged.uploads[0], staged.uploads[0]];
  await assert.rejects(
    validateAndPartitionChatFiles(twoInline, twoUploads, [smallText], { allowLargeText: true }),
    /four files/,
  );

  // Two 80 KiB text files on Claude: first inline, second staged as upload (total > 128 KiB).
  const text80k = new File([new Uint8Array(80 * 1024).fill(0x78)], 'part.txt');
  const pair = await validateAndPartitionChatFiles([], [], [text80k, text80k], { allowLargeText: true });
  assert.equal(pair.inline.length, 1);
  assert.equal(pair.uploads.length, 1);
  assert.ok(pair.inline[0].bytes <= CHAT_TEXT_LIMIT);

  // Image inline cap stays at 4 MiB even when allowLargeText is true.
  const over4MiBImage = new File([new Uint8Array(CHAT_BYTE_LIMIT + 100)], 'huge.png', { type: 'image/png' });
  await assert.rejects(
    validateAndPartitionChatFiles([], [], [over4MiBImage], { allowLargeText: true }),
    /4 MiB/,
  );

  // Drag/drop transfer feeds the same validator cleanly.
  const drop = chatDrop({ items: [{ kind: 'file' }], files: [bigReport] }, 'analyze');
  assert.equal(drop.files.length, 1);
  const fromDrop = await validateAndPartitionChatFiles([], [], drop.files, { allowLargeText: true });
  assert.equal(fromDrop.uploads.length, 1);
});

test('supportsExternalUploads restricts external uploads to regular local Claude Chat turns', () => {
  assert.equal(supportsExternalUploads({ agent: 'claude-code', isOrigin: false, text: 'hello' }), true);
  assert.equal(supportsExternalUploads({ agent: 'claude-code', isOrigin: false, text: '' }), true);
  assert.equal(supportsExternalUploads({ agent: 'codex', isOrigin: false, text: 'hello' }), false);
  assert.equal(supportsExternalUploads({ agent: 'antigravity', isOrigin: false, text: 'hello' }), false);
  assert.equal(supportsExternalUploads({ agent: 'claude-code', isOrigin: true, text: 'hello' }), false);
  assert.equal(supportsExternalUploads({ agent: 'claude-code', isOrigin: false, text: '/goal analyze' }), false);
  assert.equal(supportsExternalUploads({ agent: 'claude-code', isOrigin: false, text: '/compact' }), false);
});

test('uploadDraftFilesForTurn reports progress, cancels uploaded refs on failure or abort, and succeeds cleanly', async () => {
  const f1 = { name: 'a.csv', file: new File(['aaa'], 'a.csv'), bytes: 3, mime: 'text/csv' };
  const f2 = { name: 'b.csv', file: new File(['bbbb'], 'b.csv'), bytes: 4, mime: 'text/csv' };

  // Success with progress.
  const progressEvents = [];
  const uploadedIds = await uploadDraftFilesForTurn({
    client: {
      async uploadChatFile({ name, onProgress }) {
        onProgress?.(2, 3);
        return {
          id: 'ref-' + name,
          file: { name, mime: 'text/csv', bytes: 3, digest: 'abc' },
          expiresAt: new Date().toISOString(),
        };
      },
      async cancelChatUpload() {
        return { ok: true, cancelled: true };
      },
    },
    uploads: [f1, f2],
    turnId: '00000000-0000-0000-0000-000000000001',
    target: { action: 'create', cwd: '/project' },
    signal: new AbortController().signal,
    onProgress: p => progressEvents.push(p),
  });
  assert.deepEqual(uploadedIds, ['ref-a.csv', 'ref-b.csv']);
  assert.ok(progressEvents.length >= 2);

  // Failure on second file cancels first file's upload ref (no stale refs).
  const cancelledOnError = [];
  await assert.rejects(
    uploadDraftFilesForTurn({
      client: {
        async uploadChatFile({ name }) {
          if (name === 'b.csv') throw new Error('Server busy');
          return {
            id: 'ref-' + name,
            file: { name, mime: 'text/csv', bytes: 3, digest: 'abc' },
            expiresAt: new Date().toISOString(),
          };
        },
        async cancelChatUpload(id) {
          cancelledOnError.push(id);
          return { ok: true, cancelled: true };
        },
      },
      uploads: [f1, f2],
      turnId: '00000000-0000-0000-0000-000000000002',
      target: { action: 'send', chatId: 'chat-1' },
      signal: new AbortController().signal,
    }),
    /Server busy/,
  );
  assert.deepEqual(cancelledOnError, ['ref-a.csv']);

  // Mid-transfer abort cancels already-uploaded refs and throws AbortError.
  const controller = new AbortController();
  const cancelledOnAbort = [];
  await assert.rejects(
    uploadDraftFilesForTurn({
      client: {
        async uploadChatFile({ name }) {
          controller.abort();
          return {
            id: 'ref-' + name,
            file: { name, mime: 'text/csv', bytes: 3, digest: 'abc' },
            expiresAt: new Date().toISOString(),
          };
        },
        async cancelChatUpload(id) {
          cancelledOnAbort.push(id);
          return { ok: true, cancelled: true };
        },
      },
      uploads: [f1, f2],
      turnId: '00000000-0000-0000-0000-000000000003',
      target: { action: 'send', chatId: 'chat-1' },
      signal: controller.signal,
    }),
    err => err instanceof DOMException && err.name === 'AbortError',
  );
  assert.deepEqual(cancelledOnAbort, ['ref-a.csv']);
});
