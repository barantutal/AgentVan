import type { SessionDTO } from '@agentvan/shared';
import { statusLabel, statusTone, type Tone } from '../format.ts';

const TONE_CLASS: Record<Tone, string> = {
  working: 'bg-working dot-pulse',
  attention: 'bg-attention',
  done: 'bg-done',
  error: 'bg-error',
  idle: 'bg-transparent ring-1 ring-inset ring-faint',
  off: 'bg-border',
};

/** Color only, without the pulse animation (for count badges) */
export const TONE_DOT: Record<Tone, string> = {
  working: 'bg-working',
  attention: 'bg-attention',
  done: 'bg-done',
  error: 'bg-error',
  idle: 'bg-faint',
  off: 'bg-border',
};

export const TONE_TEXT: Record<Tone, string> = {
  working: 'text-working',
  attention: 'text-attention',
  done: 'text-done',
  error: 'text-error',
  idle: 'text-muted',
  off: 'text-faint',
};

/** Soft background and matching text color for status badges (in both themes) */
export const TONE_BADGE: Record<Tone, string> = {
  working: 'bg-working-soft text-working',
  attention: 'bg-attention-soft text-attention',
  done: 'bg-done-soft text-done',
  error: 'bg-error-soft text-error',
  idle: 'bg-raised text-muted',
  off: 'bg-raised text-faint',
};

export function StatusDot({ session }: { session: Pick<SessionDTO, 'status' | 'unread' | 'attention'> | null }) {
  if (!session) return <span className="inline-block size-2 shrink-0 rounded-full bg-border" />;
  return (
    <span
      className={`inline-block size-2 shrink-0 rounded-full ${TONE_CLASS[statusTone(session)]}`}
      role="img"
      aria-label={statusLabel(session)}
      title={statusLabel(session)}
    />
  );
}
