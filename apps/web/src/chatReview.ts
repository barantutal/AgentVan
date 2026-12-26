import type {
  ChatReviewFinding,
  ChatReviewMode,
  ChatReviewRecord,
  ChatReviewSeverity,
} from '@agentvan/shared';

export const REVIEW_DISCLOSURE =
  'Send applied patches, including context lines and relative file names, to Claude Code using your local CLI account. Each review can consume quota or incur charges. Claude receives no chat history and cannot edit your project.';

export const REVIEW_SCOPE_NOTE =
  'Reviews applied Codex patches only. Shell edits, external tools and changes made outside Codex may be missing.';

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
  const files = `${review.fileCount} ${review.fileCount === 1 ? 'file' : 'files'}`;
  if (review.status === 'queued') return `Claude queued to review ${files}`;
  if (review.status === 'running') return `Claude is reviewing ${files}`;
  const activeCount = review.findings.filter(f => !f.dismissed).length;
  const totalCount = review.findings.length;
  if (review.status === 'completed') {
    if (totalCount === 0) return `Claude Code · ${files} reviewed`;
    const findingLabel = `${activeCount} ${activeCount === 1 ? 'finding' : 'findings'}`;
    return `Claude Code · ${findingLabel} · ${files} reviewed`;
  }
  return `Claude Code · ${review.status}`;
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
