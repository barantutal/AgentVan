import { phoneChatText } from './chat.ts';
import { shellQuotedContentBytes } from './textSelect.ts';

export type HandoffDestination = 'chat' | 'terminal' | 'machine';
export type HandoffMode = 'smart' | 'detailed';
export type HandoffBudgetTarget = HandoffDestination | 'recovery';

export const HANDOFF_DESTINATIONS: readonly HandoffDestination[] = ['chat', 'terminal', 'machine'];
export const HANDOFF_MODES: readonly HandoffMode[] = ['smart', 'detailed'];

export interface DestinationBudget {
  /** Target UTF-16 code units for generated prompt. */
  targetChars: number;
  /** Hard transport limit in UTF-16 code units. */
  hardMaxChars: number;
  /** Shell-quoted UTF-8 byte target for generated prompt (terminal & recovery). */
  targetShellBytes?: number;
  /** Hard shell-quoted UTF-8 byte limit for the prompt itself (leaving headroom for CLI flags). */
  hardMaxShellBytes?: number;
}

/**
 * Single source of truth for handoff generation targets and transport constraints.
 * All target values are UTF-16 code units; terminal and recovery additionally bound
 * shell-quoted UTF-8 bytes so POSIX/tmux command assembly stays safe.
 */
export const HANDOFF_BUDGETS = {
  chat: {
    smart: { targetChars: 16_000, hardMaxChars: 64_000 },
    detailed: { targetChars: 48_000, hardMaxChars: 64_000 },
    sessionSummaryMaxChars: 48_000,
    combinedMaxChars: 64_000,
  },
  terminal: {
    smart: { targetChars: 10_000, hardMaxChars: 20_000, targetShellBytes: 11_500, hardMaxShellBytes: 48_000 },
    detailed: { targetChars: 16_000, hardMaxChars: 20_000, targetShellBytes: 22_000, hardMaxShellBytes: 48_000 },
    /** Max byte length of the full shell command passed to tmux (agent command + flags + wrapper). */
    maxCommandBytes: 60_000,
  },
  machine: {
    smart: { targetChars: 3_500, hardMaxChars: 4_000 },
    detailed: { targetChars: 4_000, hardMaxChars: 4_000 },
  },
  recovery: {
    targetChars: 8_000,
    hardMaxChars: 10_000,
    targetShellBytes: 11_000,
    hardMaxShellBytes: 12_000,
  },
} as const;

export function isHandoffDestination(raw: unknown): raw is HandoffDestination {
  return typeof raw === 'string' && (HANDOFF_DESTINATIONS as readonly string[]).includes(raw);
}

export function isHandoffMode(raw: unknown): raw is HandoffMode {
  return typeof raw === 'string' && (HANDOFF_MODES as readonly string[]).includes(raw);
}

export function getHandoffBudget(
  destination: HandoffBudgetTarget,
  mode: HandoffMode = 'smart',
  options?: { maxCharsOverride?: number },
): DestinationBudget {
  const base: DestinationBudget =
    destination === 'recovery' ? HANDOFF_BUDGETS.recovery : HANDOFF_BUDGETS[destination][mode];
  if (options?.maxCharsOverride !== undefined && options.maxCharsOverride > 0) {
    const cappedHard = Math.min(base.hardMaxChars, options.maxCharsOverride);
    return {
      ...base,
      targetChars: Math.min(base.targetChars, cappedHard),
      hardMaxChars: cappedHard,
    };
  }
  return base;
}

export interface HandoffDraftValidation {
  valid: boolean;
  chars: number;
  maxChars: number;
  shellBytes?: number;
  maxShellBytes?: number;
  error?: string;
}

/**
 * Validates a complete serialized handoff prompt against the destination's transport limits.
 * Used identically by daemon APIs and the web review UI.
 */
export function validateHandoffDraft(
  text: string,
  destination: HandoffDestination,
  options?: { extraChars?: number; maxCharsOverride?: number },
): HandoffDraftValidation {
  const trimmed = text.trim();
  const extraChars = Math.max(0, options?.extraChars ?? 0);

  if (destination === 'machine') {
    const maxChars = Math.min(HANDOFF_BUDGETS.machine.detailed.hardMaxChars, options?.maxCharsOverride ?? Infinity);
    const chars = text.length;
    if (!trimmed) {
      return { valid: false, chars, maxChars, error: 'Handoff message cannot be empty.' };
    }
    if (chars > maxChars) {
      return {
        valid: false,
        chars,
        maxChars,
        error: `Paired machine handoff must be at most ${maxChars.toLocaleString()} characters (currently ${chars.toLocaleString()}).`,
      };
    }
    const checked = phoneChatText(text);
    if (checked === undefined || !checked) {
      return {
        valid: false,
        chars,
        maxChars,
        error: 'Paired machine handoff contains unsupported control characters or a restricted CLI prefix/suffix.',
      };
    }
    return { valid: true, chars, maxChars };
  }

  if (destination === 'terminal') {
    const maxChars = Math.min(HANDOFF_BUDGETS.terminal.detailed.hardMaxChars, options?.maxCharsOverride ?? Infinity);
    const maxShellBytes = HANDOFF_BUDGETS.terminal.detailed.hardMaxShellBytes;
    const chars = text.length;
    const shellBytes = shellQuotedContentBytes(text) + 2;
    if (!trimmed) {
      return { valid: false, chars, maxChars, shellBytes, maxShellBytes, error: 'Handoff message cannot be empty.' };
    }
    if (text.includes('\0')) {
      return {
        valid: false,
        chars,
        maxChars,
        shellBytes,
        maxShellBytes,
        error: 'Terminal prompt contains unsupported NUL bytes.',
      };
    }
    if (chars > maxChars) {
      return {
        valid: false,
        chars,
        maxChars,
        shellBytes,
        maxShellBytes,
        error: `Terminal initial prompt must be at most ${maxChars.toLocaleString()} characters (currently ${chars.toLocaleString()}).`,
      };
    }
    if (shellBytes > maxShellBytes) {
      return {
        valid: false,
        chars,
        maxChars,
        shellBytes,
        maxShellBytes,
        error: `Terminal prompt exceeds safe shell-quoted size (${shellBytes.toLocaleString()} / ${maxShellBytes.toLocaleString()} bytes).`,
      };
    }
    return { valid: true, chars, maxChars, shellBytes, maxShellBytes };
  }

  // destination === 'chat'
  const maxChars = Math.min(HANDOFF_BUDGETS.chat.combinedMaxChars, options?.maxCharsOverride ?? Infinity);
  const chars = text.length + extraChars;
  if (!trimmed && extraChars === 0) {
    return { valid: false, chars, maxChars, error: 'Handoff message cannot be empty.' };
  }
  if (chars > maxChars) {
    return {
      valid: false,
      chars,
      maxChars,
      error: `Chat handoff exceeds the ${maxChars.toLocaleString()}-character limit (currently ${chars.toLocaleString()}).`,
    };
  }
  return { valid: true, chars, maxChars };
}

export type SourceCoverageKind = 'complete' | 'partial' | 'unknown';

export interface HandoffCoverage {
  includedMessages: number;
  shortenedMessages: number;
  /** Known omitted conversational messages, or null when source coverage is partial/unknown. */
  omittedMessages: number | null;
  /** Total conversational messages when known, or null when unknown. */
  totalMessages: number | null;
  sourceCoverage: SourceCoverageKind;
  /** Number of source turns excluded by bounded retrieval window, when known. */
  omittedTurns?: number;
  /** Human-readable explanation when source coverage is not complete. */
  partialReason?: string;
}
