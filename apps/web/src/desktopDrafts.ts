import { createStore, useStore } from 'zustand';
import type { ChatAgent, ChatCommand, ChatPermission, ChatToolProfile } from '@agentvan/shared';
import type { ChatDraft } from './chatDrafts.ts';
import type { QuestionDraft } from './components/ChatQuestions.tsx';
import type { ModelChoice } from './components/ModelPicker.tsx';
import type { Pane } from './store.ts';

type ChatPane = Extract<Pane, { kind: 'chat' }>;
type Override<T> = { turnId?: string; key: string; value: T };
interface Composer {
  content: ChatDraft;
  summary?: string;
  preferSummary?: boolean;
  cwd: string;
  selected: ChatAgent;
  choice: ModelChoice;
  mode?: Override<ChatPermission>;
  tools?: Override<ChatToolProfile>;
  busy: boolean;
  uploading?: boolean;
  retry?: ChatCommand;
}

export function composerKey(pane: ChatPane) {
  if (pane.id) return 'chat:' + pane.id;
  if (pane.sourceId) return 'session:' + pane.sourceId;
  return 'new:' + pane.draftKey;
}

// Only retain composers with work to recover. Never serialize file contents or commands.
const retained = createStore(() => new Map<string, ReturnType<typeof createComposer>>());
function createComposer(pane: ChatPane, agent: ChatAgent, model: string) {
  const key = composerKey(pane);
  const state = createStore<Composer>(() => ({
    content: { text: pane.initialPrompt ?? '', files: [] }, cwd: pane.cwd ?? '',
    selected: agent, choice: { model, effort: '', fast: false }, busy: false,
  }));
  function edit(expected: ChatDraft, next: ChatDraft) {
    const current = state.getState();
    if (current.uploading || current.content !== expected) return;
    if (next.pathTokens?.length && next.text !== expected.text) {
      const pathTokens = next.pathTokens.filter(token => next.text.includes(token));
      if (pathTokens.length !== next.pathTokens.length) next = { ...next, pathTokens };
    }
    state.setState({ content: next });
  }
  function finishSend(sent: ChatDraft) {
    const unchanged = state.getState().content === sent;
    state.setState(unchanged
      ? { content: { text: '', files: [] }, retry: undefined, summary: undefined }
      : { retry: undefined });
    return unchanged;
  }
  const entry = { pane, state, key, sync, edit, finishSend };
  function sync() {
    const { content, summary, retry, busy } = state.getState();
    const entries = new Map(retained.getState());
    if (entries.has(key) && entries.get(key) !== entry) return;
    if (content.text || content.files.length || content.uploads?.length || summary !== undefined || retry || busy) entries.set(key, entry);
    else if (!entries.delete(key)) return;
    retained.setState(entries, true);
  }
  state.subscribe(sync);
  return entry;
}

export function desktopComposer(pane: ChatPane, agent: ChatAgent, model: string) {
  return retained.getState().get(composerKey(pane)) ?? createComposer(pane, agent, model);
}

export function useDesktopDrafts() {
  return useStore(retained);
}

const questions = new Map<string, { turnId: string; drafts: Map<string, QuestionDraft> }>();
export function questionDraftsFor(id: string, turnId: string) {
  const current = questions.get(id);
  if (current?.turnId === turnId) return current.drafts;
  const drafts = new Map<string, QuestionDraft>();
  questions.set(id, { turnId, drafts });
  return drafts;
}

export function pruneQuestions(id: string, turnId: string, pending: boolean) {
  if (!pending || questions.get(id)?.turnId !== turnId) questions.delete(id);
}

export function guardDrafts(event: BeforeUnloadEvent) {
  if (!retained.getState().size && !Array.from(questions.values()).some(q => q.drafts.size)) return;
  event.preventDefault();
  event.returnValue = true;
}
