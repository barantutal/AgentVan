import test from 'node:test';
import assert from 'node:assert/strict';
import { contextWeight } from '@agentvan/shared';
import { tsImport } from 'tsx/esm/api';
import { CHAT_COLLAPSED_FOLDERS_KEY, CHAT_GROUP_MORE, CHAT_GROUP_PAGE, chatContextBanner, chatDrop, chatGroupPage, loadCollapsedChatFolders, quoteText, matchesChat, mergeChatPage, fileMention, slashMention, messageKeys, toggleCollapsedChatFolder } from '../src/chatTools.ts';

const folder = { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }) };

test('attachment-only inputs reject mixed folder transfers before reading any bytes', async () => {
  const { readFiles } = await tsImport('../src/components/AnswerFiles.tsx', import.meta.url);
  const file = new File(['hello'], 'note.txt');
  const transfer = { items: [{ kind: 'string' }, { kind: 'file' }], files: [file] };
  assert.equal((await readFiles([], transfer))[0].name, 'note.txt');
  let read = false;
  file.arrayBuffer = async () => { read = true; throw new Error('Unexpected read'); };
  transfer.items.push(folder);
  transfer.files.push(new File([], 'src'));
  await assert.rejects(readFiles([], transfer), /folder path/);
  assert.equal(read, false);
});

test('dropping folders inserts quoted references and keeps only regular files as attachments', () => {
  const file = new File(['hello'], 'note.txt');
  const drop = {
    items: [{ kind: 'string' }, folder, { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false }) }, folder],
    files: [new File([], 'My Project'), file, new File([], 'src')],
  };
  const result = chatDrop(drop, 'Review', f => '/work/' + f.name);
  assert.equal(result.text, 'Review @"/work/My Project" @/work/src ');
  assert.deepEqual(result.files, [file]);
});

test('folder drops require a real local path and respect the draft length limit', () => {
  const drop = { items: [folder], files: [new File([], 'src')] };
  assert.deepEqual(chatDrop(drop, '', () => '/src'), { text: '@/src ', files: [] });
  assert.throws(() => chatDrop(drop, ''), /Paste its path/);
  assert.throws(() => chatDrop(drop, '', () => ''), /Paste its path/);
  assert.throws(() => chatDrop(drop, 'x'.repeat(64000), () => '/src'), /Shorten/);
});

test('ordinary file drops still work without directory metadata', () => {
  const files = [new File(['hello'], 'note.txt')];
  assert.deepEqual(chatDrop({ items: [{ kind: 'file' }], files }, 'draft'), { text: 'draft', files });
});

test('reply and activity identity survives prepending older turns and streaming edits', () => {
  const items = [{ turnKey: 'a' }, { text: 'first' }, { text: 'second' }, { turnKey: 'b' }, { text: 'live' }];
  const keys = messageKeys(items);
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(messageKeys([{ turnKey: 'older' }, {}, ...items]).slice(2), keys);
  assert.deepEqual(messageKeys([...items.slice(0, -1), { text: 'updated' }]), keys);
});

test('chat search combines terms across project, title and agent', () => {
  assert.ok(matchesChat(' CODEX   fix ', 'Fix login', 'app', 'Codex'));
  assert.ok(matchesChat('izin', 'İzinler'));
  assert.ok(!matchesChat('fix api', 'Fix login', 'app', 'Codex'));
});

test('chatGroupPage slices folders initially to 5 and adds 20 per click', () => {
  const chats = Array.from({ length: 35 }, (_, i) => `chat-${i + 1}`);

  assert.equal(CHAT_GROUP_PAGE, 5);
  assert.equal(CHAT_GROUP_MORE, 20);

  // Small folder fits without a "show more" button.
  const small = chatGroupPage(chats.slice(0, 5));
  assert.equal(small.visible.length, 5);
  assert.equal(small.hidden, 0);
  assert.equal(small.moreLabel, null);

  // Singular label when only one chat is hidden.
  const singleHidden = chatGroupPage(chats.slice(0, 6));
  assert.equal(singleHidden.visible.length, 5);
  assert.equal(singleHidden.hidden, 1);
  assert.equal(singleHidden.moreLabel, 'Show 1 more chat');

  // Exact page increment omits "(N hidden)".
  const exactBatch = chatGroupPage(chats.slice(0, 25));
  assert.equal(exactBatch.visible.length, 5);
  assert.equal(exactBatch.hidden, 20);
  assert.equal(exactBatch.moreLabel, 'Show 20 more chats');

  // Larger folders show 5 initially, then +20 with hidden count, then the remainder.
  const first = chatGroupPage(chats);
  assert.deepEqual(first.visible, chats.slice(0, 5));
  assert.equal(first.hidden, 30);
  assert.equal(first.nextLimit, 25);
  assert.equal(first.moreLabel, 'Show 20 more chats (30 hidden)');

  const second = chatGroupPage(chats, first.nextLimit);
  assert.deepEqual(second.visible, chats.slice(0, 25));
  assert.equal(second.hidden, 10);
  assert.equal(second.nextLimit, 45);
  assert.equal(second.moreLabel, 'Show 10 more chats');

  const third = chatGroupPage(chats, second.nextLimit);
  assert.deepEqual(third.visible, chats);
  assert.equal(third.hidden, 0);
  assert.equal(third.moreLabel, null);
});

test('collapsed chat folders persist toggles and ignore invalid storage entries', () => {
  const data = new Map();
  const storage = {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
  };

  assert.deepEqual([...loadCollapsedChatFolders(storage)], []);

  const afterCollapse = toggleCollapsedChatFolder(new Set(), 'recent:/work/app', storage);
  assert.deepEqual([...afterCollapse], ['recent:/work/app']);
  assert.deepEqual([...loadCollapsedChatFolders(storage)], ['recent:/work/app']);

  const afterSecond = toggleCollapsedChatFolder(afterCollapse, 'archived:/work/app', storage);
  assert.deepEqual([...afterSecond], ['recent:/work/app', 'archived:/work/app']);

  const afterExpand = toggleCollapsedChatFolder(afterSecond, 'recent:/work/app', storage);
  assert.deepEqual([...afterExpand], ['archived:/work/app']);
  assert.deepEqual([...loadCollapsedChatFolders(storage)], ['archived:/work/app']);

  data.set(CHAT_COLLAPSED_FOLDERS_KEY, JSON.stringify(['recent:/ok', 42, null]));
  assert.deepEqual([...loadCollapsedChatFolders(storage)], ['recent:/ok']);

  data.set(CHAT_COLLAPSED_FOLDERS_KEY, '{invalid');
  assert.deepEqual([...loadCollapsedChatFolders(storage)], []);

  const brokenStorage = {
    getItem: () => { throw new Error('blocked'); },
    setItem: () => { throw new Error('blocked'); },
  };
  assert.deepEqual([...loadCollapsedChatFolders(brokenStorage)], []);
  assert.deepEqual([...toggleCollapsedChatFolder(new Set(), 'recent:/work/app', brokenStorage)], ['recent:/work/app']);
});

test('quotes preserve drafts and line breaks without silently truncating', () => {
  assert.equal(quoteText('draft', 'one\ntwo', 100), 'draft\n\n> one\n> two\n\n');
  assert.equal(quoteText('draft', 'long', 10), undefined);
});

test('file mentions honor the caret and ignore email addresses', () => {
  assert.deepEqual(fileMention('edit @src later', 9), { start: 5, end: 9, query: 'src' });
  assert.equal(fileMention('user@host', 9), undefined);
  assert.equal(fileMention('\n@', 2).query, '');
});

test('slash mentions match only leading slash commands at the caret', () => {
  assert.deepEqual(slashMention('/pl', 3), { start: 0, end: 3, query: 'pl' });
  assert.deepEqual(slashMention('/', 1), { start: 0, end: 1, query: '' });
  assert.equal(slashMention('/plan something', 15), undefined);
  assert.equal(slashMention('hello /plan', 11), undefined);
});

test('phone refresh replaces the overlapping tail without losing loaded history', () => {
  const previous = { before: 4, turnId: 'b', messages: [{ turnKey: 'a' }, { text: 'answer' }, { turnKey: 'b' }] };
  const next = { before: 8, turnId: 'c', messages: [{ turnKey: 'b' }, { text: 'updated' }, { turnKey: 'c' }] };
  const merged = mergeChatPage(previous, next);
  assert.equal(merged.before, 4);
  assert.deepEqual(merged.messages, [...previous.messages.slice(0, 2), ...next.messages]);
  assert.deepEqual(mergeChatPage(merged, next), merged);
  const other = { turnId: 'd', messages: [{ turnKey: 'd' }] };
  assert.equal(mergeChatPage(merged, other), other);
});

test('chatContextBanner matches heavy-context and compact rules for idle Claude chats only', () => {
  const now = Date.parse('2026-12-24T12:00:00.000Z');
  const ago = (minutes) => new Date(now - minutes * 60_000).toISOString();
  const baseChat = { agent: 'claude-code', status: 'ready', sessionId: 's1' };

  const expiredSession = { id: 's1', contextTokens: 120_000, lastActivityAt: ago(70), lastModelCallAt: ago(70) };
  const expiredWeight = contextWeight(expiredSession, now);
  assert.equal(
    chatContextBanner({ chat: baseChat, session: expiredSession, weight: expiredWeight, acknowledgedAt: undefined, compactDismissedAt: undefined, stamp: expiredSession.lastModelCallAt }),
    'notice',
  );
  // Dismissing for the current idle stamp hides the notice until the next model call.
  assert.equal(
    chatContextBanner({ chat: baseChat, session: expiredSession, weight: expiredWeight, acknowledgedAt: expiredSession.lastModelCallAt, compactDismissedAt: undefined, stamp: expiredSession.lastModelCallAt }),
    null,
  );
  // Hidden while working, archived, missing session, or for non-Claude agents.
  assert.equal(
    chatContextBanner({ chat: { ...baseChat, status: 'working' }, session: expiredSession, weight: expiredWeight, acknowledgedAt: undefined, compactDismissedAt: undefined, stamp: expiredSession.lastModelCallAt }),
    null,
  );
  assert.equal(
    chatContextBanner({ chat: { ...baseChat, archived: true }, session: expiredSession, weight: expiredWeight, acknowledgedAt: undefined, compactDismissedAt: undefined, stamp: expiredSession.lastModelCallAt }),
    null,
  );
  assert.equal(
    chatContextBanner({ chat: { ...baseChat, agent: 'codex' }, session: expiredSession, weight: expiredWeight, acknowledgedAt: undefined, compactDismissedAt: undefined, stamp: expiredSession.lastModelCallAt }),
    null,
  );
  assert.equal(
    chatContextBanner({ chat: { ...baseChat, status: 'error', sessionId: undefined }, session: expiredSession, weight: expiredWeight, acknowledgedAt: undefined, compactDismissedAt: undefined, stamp: expiredSession.lastModelCallAt }),
    null,
  );

  // Valid cache + >=150k tokens triggers compact suggestion until dismissed for the current size band.
  const heavySession = { id: 's1', contextTokens: 160_000, lastActivityAt: ago(5), lastModelCallAt: ago(5) };
  const heavyWeight = contextWeight(heavySession, now);
  assert.equal(
    chatContextBanner({ chat: baseChat, session: heavySession, weight: heavyWeight, acknowledgedAt: undefined, compactDismissedAt: undefined, stamp: heavySession.lastModelCallAt }),
    'compact',
  );
  assert.equal(
    chatContextBanner({ chat: baseChat, session: heavySession, weight: heavyWeight, acknowledgedAt: undefined, compactDismissedAt: 160_000, stamp: heavySession.lastModelCallAt }),
    null,
  );
  // Closing cache window (>=40m idle, >=100k tokens) shows compact suggestion tied to acknowledgedAt.
  const closingSession = { id: 's1', contextTokens: 110_000, lastActivityAt: ago(45), lastModelCallAt: ago(45) };
  const closingWeight = contextWeight(closingSession, now);
  assert.equal(
    chatContextBanner({ chat: baseChat, session: closingSession, weight: closingWeight, acknowledgedAt: undefined, compactDismissedAt: 110_000, stamp: closingSession.lastModelCallAt }),
    'compact',
  );
  assert.equal(
    chatContextBanner({ chat: baseChat, session: closingSession, weight: closingWeight, acknowledgedAt: closingSession.lastModelCallAt, compactDismissedAt: undefined, stamp: closingSession.lastModelCallAt }),
    null,
  );
});
