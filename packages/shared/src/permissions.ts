export interface TaskScope {
  projectId: string;
  runId: string;
  taskId: string;
  agent: string;
  model: string;
  policyRevision: number;
}
export interface ReadScope extends TaskScope {
  accountId: string;
  provider: string;
  operation: string;
  attemptId: string;
  lockRevision: string;
}
export type PermissionChoice = 'once' | 'task' | 'deny' | 'revoke' | 'private' | 'share';
export interface PermissionRequest extends ReadScope {
  id: string;
  label: string;
  parameters: string;
  expires: number;
  remaining: number;
  lastUsed: number | null;
  state: 'pending' | 'active' | 'review';
  review?: { text: string; slot?: string };
  project?: string;
}
export interface PermissionEvent extends ReadScope {
  at: number;
  reason: string;
  id: string;
}
export interface PermissionSnapshot {
  requests: PermissionRequest[];
  history: PermissionEvent[];
}
