import {
  getHandoffBudget,
  phoneChatText,
  selectText,
  shellQuotedContentBytes,
  utf16Cost,
  validateHandoffDraft,
  type HandoffDestination,
  type HandoffDraftValidation,
  type HandoffMode,
  type HandoffPackage,
} from '@agentvan/shared';

export type HandoffDraftView = 'preview' | 'edit';

export interface GeneratedDraftPayload {
  prompt: string;
  pkg?: HandoffPackage | null;
  turnId?: string;
  revision?: string;
  mode?: HandoffMode;
  destination?: HandoffDestination;
  canSummarize?: boolean;
}

export interface HandoffDraftState {
  destination: HandoffDestination;
  mode: HandoffMode;
  view: HandoffDraftView;
  text: string;
  generatedText: string;
  pkg: HandoffPackage | null;
  turnId?: string;
  revision?: string;
  canSummarize: boolean;
  /** Newly generated draft held aside when the user has unsaved manual edits. */
  pending: GeneratedDraftPayload | null;
}

export function createHandoffDraftState(
  destination: HandoffDestination,
  mode: HandoffMode = 'smart',
  initialText = '',
): HandoffDraftState {
  return {
    destination,
    mode,
    view: 'edit',
    text: initialText,
    generatedText: initialText,
    pkg: null,
    canSummarize: false,
    pending: null,
  };
}

export function isDraftEdited(state: Pick<HandoffDraftState, 'text' | 'generatedText'>): boolean {
  return state.text !== state.generatedText;
}

/** Only an untouched initial state should start a request automatically. */
export function chatDraftPhase(
  state: Pick<HandoffDraftState, 'turnId'>,
  currentTurnId: string,
  loading: boolean,
  error: string,
) {
  if (state.turnId) return state.turnId === currentTurnId ? 'ready' : 'stale';
  if (loading) return 'loading';
  return error ? 'failed' : 'initial';
}

/**
 * Applies a newly fetched/generated draft. If the user has unsaved manual edits
 * (and `force` is not true), preserves `state.text` intact and stores the newer
 * draft in `state.pending` so the user can explicitly choose to replace or keep.
 */
export function applyGeneratedDraft(
  state: HandoffDraftState,
  next: GeneratedDraftPayload,
  options?: { force?: boolean },
): HandoffDraftState {
  const nextMode = next.mode ?? state.mode;
  const nextDest = next.destination ?? state.destination;
  const edited = !options?.force && isDraftEdited(state);

  if (edited) {
    // Keep the reviewed text, package and source identity together until
    // the user explicitly adopts the replacement.
    return {
      ...state,
      pending: {
        ...next,
        mode: nextMode,
        destination: nextDest,
      },
    };
  }

  return {
    ...state,
    destination: nextDest,
    mode: nextMode,
    text: next.prompt,
    generatedText: next.prompt,
    pkg: next.pkg !== undefined ? next.pkg : state.pkg,
    turnId: next.turnId ?? state.turnId,
    revision: next.revision ?? state.revision,
    canSummarize: next.canSummarize ?? state.canSummarize,
    pending: null,
  };
}

export function editDraftText(state: HandoffDraftState, nextText: string): HandoffDraftState {
  return { ...state, text: nextText };
}

export function acceptPendingDraft(state: HandoffDraftState): HandoffDraftState {
  if (!state.pending) return state;
  return applyGeneratedDraft(state, state.pending, { force: true });
}

export function dismissPendingDraft(state: HandoffDraftState): HandoffDraftState {
  if (!state.pending) return state;
  return { ...state, pending: null };
}

export function resetDraftToGenerated(state: HandoffDraftState): HandoffDraftState {
  return { ...state, text: state.generatedText, pending: null };
}

export function validateDraftState(
  state: Pick<HandoffDraftState, 'text' | 'destination'>,
  options?: { extraChars?: number; maxCharsOverride?: number },
): HandoffDraftValidation {
  return validateHandoffDraft(state.text, state.destination, options);
}

/**
 * Produces a shorter reviewable version of an oversized draft when switching
 * to a tighter destination (e.g., Chat -> Terminal), using the shared safe
 * structure-preserving text selector.
 */
export function shortenDraftForDestination(
  text: string,
  destination: HandoffDestination,
  mode: HandoffMode = 'smart',
): string {
  const budget = getHandoffBudget(destination, mode);
  let out = selectText(text, { budget: budget.targetChars, cost: utf16Cost, mode: 'both' }).text;
  if (destination === 'terminal' && budget.targetShellBytes !== undefined) {
    const maxContentBytes = Math.max(0, budget.targetShellBytes - 2);
    if (shellQuotedContentBytes(out) > maxContentBytes) {
      out = selectText(out, { budget: maxContentBytes, cost: shellQuotedContentBytes, mode: 'both' }).text;
    }
  }
  return out;
}

/**
 * Computes the exact payload submitted to the target after documented normalization.
 * - Chat: exact reviewed text (or `[summary, message].filter(Boolean).join('\n\n')` for Sessions -> Chat)
 * - Terminal: exact reviewed text
 * - Paired machine: `phoneChatText(text)` (CRLF normalized and trimmed)
 */
export function reviewedSubmissionPayload(
  text: string,
  destination: HandoffDestination,
  extraUserMessage?: string,
): string | undefined {
  if (destination === 'machine') {
    return phoneChatText(text);
  }
  if (extraUserMessage !== undefined) {
    const parts = [text.trim(), extraUserMessage.trim()].filter(Boolean);
    return parts.join('\n\n');
  }
  return text;
}
