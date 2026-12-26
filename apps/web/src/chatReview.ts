import { agents } from './chatModels.ts';
import type {
  ChatReviewFinding,
  ChatReviewMode,
  ChatReviewOptions,
  ChatReviewRecord,
  ChatReviewSeverity,
} from '@agentvan/shared';

export function reviewDisclosure(reviewer: ChatReviewRecord['reviewer']): string {
  const retention = reviewer === 'gemini' || reviewer === 'antigravity' ? ' The CLI may save this review locally.' : '';
  return `Send applied patches, including context lines, relative file names and full file writes, to ${agents[reviewer]} through your local CLI. Reviews may use quota or incur charges. The reviewer receives no chat history and cannot edit your project.${retention}`;
}

export function scopeName({ scope, target, fallback }: ChatReviewOptions & { fallback?: boolean }): string {
  if (scope === 'working-tree') return fallback ? 'Auto → Working tree' : 'Working tree';
  if (scope === 'branch') return 'Branch vs ' + target;
  if (scope === 'pr') return 'Pull request #' + target;
  return 'This turn';
}

export function projectDisclosure(reviewer: ChatReviewRecord['reviewer'], scope: ChatReviewOptions['scope']): string {
  const source = scope === 'pr' ? 'the GitHub PR diff via gh'
    : scope === 'branch' ? 'committed changes since the common ancestor of HEAD and the base branch'
    : 'all changes in this folder since HEAD, including other work and non-ignored untracked files';
  const context = scope === 'pr' ? '' : ' The reviewer can request related tracked source files.';
  return `Share ${source} with ${agents[reviewer]} for read-only review.${context} Large reviews may use multiple calls and incur charges. The CLI may save its own session.`;
}

export const REVIEW_SCOPE_NOTE =
  'Covers reported file edits only. Shell edits, subagent edits and changes made by external tools may be missing.';

export const REVIEW_CLEAN_LABEL = 'No issues found in the reviewed patches';

const SEVERITY_LABEL: Record<ChatReviewSeverity, string> = {
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

export function severityLabel(severity: ChatReviewSeverity): string {
  return SEVERITY_LABEL[severity];
}

export function findingLocation(finding: Pick<ChatReviewFinding, 'path' | 'patchOrdinal' | 'lineNumber' | 'lineId'>): string {
  const line = finding.lineNumber !== undefined ? `line ${finding.lineNumber}` : finding.lineId;
  return `${finding.path} · patch ${finding.patchOrdinal} · ${line}`;
}

export function reviewModeBadge(mode: ChatReviewMode, model?: string): string {
  if (mode === 'off') return 'Second opinion · Off';
  const suffix = model ? ` (${model})` : '';
  return mode === 'next-turn'
    ? `Second opinion · Next turn${suffix}`
    : `Second opinion · Auto${suffix}`;
}

export function reviewHeaderSummary(review: ChatReviewRecord): string {
  const name = agents[review.reviewer];
  const short = review.reviewer === 'claude-code' ? 'Claude' : name;
  if (!review.fileCount && (review.status === 'queued' || review.status === 'running')) {
    return `${name} · ${review.status === 'queued' ? 'Queued' : 'Preparing comparison'}`;
  }
  const files = `${review.fileCount} ${review.fileCount === 1 ? 'file' : 'files'}`;
  if (review.status === 'queued') return `${short} queued to review ${files}`;
  if (review.status === 'running') return `${short} is reviewing ${files}`;
  const activeCount = review.findings.filter(f => !f.dismissed).length;
  const totalCount = review.findings.length;
  if (review.status === 'completed') {
    if (totalCount === 0) return `${name} · ${files} reviewed`;
    const findingLabel = `${activeCount} ${activeCount === 1 ? 'finding' : 'findings'}`;
    return `${name} · ${findingLabel} · ${files} reviewed`;
  }
  return `${name} · ${review.status}`;
}

export function hasActiveReviews(reviews: readonly ChatReviewRecord[]): boolean {
  return reviews.some(r => r.status === 'queued' || r.status === 'running');
}

export function expireReviewExcerpts(reviews: readonly ChatReviewRecord[], now: number): ChatReviewRecord[] {
  return reviews.map(review => ({
    ...review,
    findings: review.findings.map(finding => {
      const { excerptExpiresAt, excerpt, highlightLine, ...rest } = finding;
      if (excerptExpiresAt === undefined || excerptExpiresAt > now) return finding;
      return { ...rest, excerptExpired: true };
    }),
  }));
}

export function formatFindingFeedback(finding: ChatReviewFinding): string {
  const lines = [
    `> [${severityLabel(finding.severity)}] ${finding.title}`,
    `> ${findingLocation(finding)}`,
    `> ${finding.impact}`,
    `> Suggested check/fix: ${finding.suggestion}`,
  ];
  return lines.join('\n');
}

export function appendFindingsToDraft(
  currentDraft: string,
  findings: readonly ChatReviewFinding[],
  maxChars = 64_000,
): { ok: true; text: string } | { ok: false; error: string } {
  if (!findings.length) return { ok: true, text: currentDraft };
  const intro = 'Please verify this second-opinion feedback against the current code before making changes:';
  const block = [intro, ...findings.map(formatFindingFeedback)].join('\n\n');
  const next = currentDraft.trim() ? `${currentDraft.trimEnd()}\n\n${block}` : block;
  if (next.length > maxChars) {
    return { ok: false, error: 'Shorten the current draft before adding review feedback.' };
  }
  return { ok: true, text: next };
}
