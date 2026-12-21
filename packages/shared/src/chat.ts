import type { TranscriptItem } from './index.ts';

export type ChatAgent = 'claude-code' | 'codex' | 'antigravity';
export type ChatStatus = 'working' | 'approval' | 'stopping' | 'ready' | 'stopped' | 'error';
export interface ChatSummary {
  id: string;
  agent: ChatAgent;
  from?: { id: string; turnId: string };
  /** Claude uses the local ID. Codex assigns its thread ID at startup. */
  sessionId?: string;
  cwd: string;
  checkoutRoot?: string;
  model: string;
  title: string;
  updatedAt: string;
  turnId: string;
  status: ChatStatus;
}

export type ChatRequest =
  | { id: string; tool: 'Edit' | 'Write'; path: string; before?: string; after: string; replaceAll?: boolean }
  | { id: string; tool: 'Patch'; changes: ChatFileChange[] }
  | { id: string; tool: 'AskUserQuestion'; question: { text: string; options: string[] } };

export interface ChatFileChange {
  path: string;
  kind: 'update' | 'add' | 'delete';
  moveTo?: string;
  diff: string;
}

export interface ChatTurn {
  id: string;
  items: TranscriptItem[];
  error?: string;
}

/** The initial frame replaces local state. Subsequent frames replace just the identified turn. */
export type ChatFrame =
  | { type: 'snapshot'; chat: ChatSummary; turns: ChatTurn[]; pending?: ChatRequest }
  | { type: 'turn'; chat: ChatSummary; turn: ChatTurn; pending?: ChatRequest };

export type ChatCommand =
  | { action: 'create'; agent?: ChatAgent; from?: ChatSummary['from']; cwd: string; model: string; text: string; turnId: string }
  | { action: 'send'; id: string; previous: string; turnId: string; text: string }
  | { action: 'stop'; id: string; turnId: string }
  | { action: 'decide'; id: string; turnId: string; requestId: string; allow: boolean; answer?: string };

export interface ChatChanges {
  root: string;
  files: {
    path: string;
    /** Git's two-column index and working-tree status. */
    status: string;
    preexisting: boolean;
    edited: boolean;
  }[];
  diff?: { staged?: string; unstaged?: string; notice?: string };
}
