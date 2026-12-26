import { useState, useSyncExternalStore } from 'react';
import type { PhoneChat } from '@agentvan/shared';
import type { DraftFile } from './components/AnswerFiles.tsx';
import type { StagedDraftUpload } from './chatExternalFiles.ts';
import { PhoneDraftStorage } from './phoneDraftStorage.ts';

// Only opted-in phone follow-ups can persist. Files and answer forms stay in memory.
export type ChatDraft = {
  text: string;
  files: DraftFile[];
  uploads?: StagedDraftUpload[];
  /** Quoted paths already chosen as text in the desktop composer. Never sent separately. */
  pathTokens?: string[];
};
const empty: ChatDraft = { text: '', files: [], uploads: [] };
const drafts = new Map<string, ChatDraft>();
type AnswerDraft = { answers: (string | number[])[]; files: Record<number, DraftFile[]> };
export const phoneAnswers = new Map<string, Map<string, AnswerDraft>>();
const listeners = new Set<() => void>();
let saved: PhoneDraftStorage | undefined;
export function syncPhoneDrafts(chats: PhoneChat[], keys: Record<string, string> | undefined, failed: () => void) {
  saved ??= new PhoneDraftStorage(() => localStorage, failed);
  const allowed = new Map<string, string>();
  for (const chat of chats) {
    const secret = keys?.[chat.grant];
    if (secret) allowed.set(phoneDraftKey(chat), secret);
  }
  void saved.sync(allowed, id => drafts.get(id)?.text, (id, text) => {
    if (drafts.has(id)) return;
    drafts.set(id, { text, files: [] });
    for (const listener of listeners) listener();
  });
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function phoneDraftKey(chat: PhoneChat) {
  return chat.grant + ':' + chat.id;
}

export function phoneQuestionKey(chat: PhoneChat) {
  return phoneDraftKey(chat) + ':' + chat.turnId;
}

export function retainPhoneDrafts(chats: PhoneChat[]) {
  const allowed = new Set(chats.map(phoneDraftKey));
  for (const key of drafts.keys()) {
    if (!allowed.has(key)) drafts.delete(key);
  }
  const pending = new Set(chats.filter(c => c.action === 'decide').map(phoneQuestionKey));
  for (const key of phoneAnswers.keys()) {
    if (!pending.has(key)) phoneAnswers.delete(key);
  }
}

// New task/chat forms own their contents. Only register their lifetime with the native bridge.
const dirtyForms = new Set<symbol>();
export function registerUnsavedForm() {
  const token = Symbol();
  dirtyForms.add(token);
  return () => { dirtyForms.delete(token); };
}

export function countUnsavedDrafts(): number {
  let count = dirtyForms.size;
  for (const draft of drafts.values()) {
    if (draft.text.trim().length > 0 || draft.files.length > 0 || (draft.uploads?.length ?? 0) > 0) count += 1;
  }
  for (const byKey of phoneAnswers.values()) {
    for (const answer of byKey.values()) {
      const hasText = answer.answers.some((item) => (typeof item === 'string' ? item.trim().length > 0 : item.length > 0));
      const hasFiles = Object.values(answer.files).some((list) => list.length > 0);
      if (hasText || hasFiles) count += 1;
    }
  }
  return count;
}

export function useChatDraft(key?: string) {
  const [local, setLocal] = useState(empty);
  const value = useSyncExternalStore(subscribe, () => key ? drafts.get(key) ?? empty : local);
  function update(next: ChatDraft) {
    if (!key) return setLocal(next);
    // A late response from an unmounted composer must not erase a newer edit.
    if ((drafts.get(key) ?? empty) !== value) return;
    if (!next.text && !next.files.length && !(next.uploads?.length ?? 0)) drafts.delete(key);
    else drafts.set(key, next);
    if (next.text !== value.text) void saved?.write(key, next.text);
    for (const listener of listeners) listener();
  }
  const uploads = value.uploads ?? [];
  return {
    ...value,
    uploads,
    setDraft: update,
    setText: (text: string) => update({ ...value, text }),
    setFiles: (files: DraftFile[]) => update({ ...value, files }),
    setUploads: (nextUploads: StagedDraftUpload[]) => update({ ...value, uploads: nextUploads }),
    clear: () => update(empty),
  };
}
