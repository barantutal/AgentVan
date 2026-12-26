import { defaultReviewer, EFFORT_CHOICES, MODEL_CHOICES, CHAT_REVIEW_AGENTS, type ChatAgent, type ChatReviewSelection } from '@agentvan/shared';
import { maskSecrets } from '../summarizer.ts';

export function reviewOptionError(author: ChatAgent, options: Partial<ChatReviewSelection>, manual = false): string | undefined {
  const { scope = 'auto', allowWorkingTree, instructions, target } = options;
  if (!(manual ? ['working-tree', 'branch', 'pr'] : ['auto', 'turn']).includes(scope)) return 'Invalid review scope.';
  if (allowWorkingTree !== undefined && (typeof allowWorkingTree !== 'boolean' || (allowWorkingTree && scope !== 'auto'))) {
    return 'Invalid working tree consent.';
  }
  if (instructions !== undefined && (typeof instructions !== 'string' || instructions.length > 2000 ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uFFFD\u202a-\u202e\u2066-\u2069]|-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(instructions) ||
      maskSecrets(instructions).count)) return 'Use plain review instructions without credentials (up to 2,000 characters).';
  if (scope === 'branch') {
    if (typeof target !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.\/-]{0,179}$/.test(target) ||
        target.includes('..') || target.includes('//') || maskSecrets(target).count) return 'Enter a local or remote-tracking base branch.';
  } else if (scope === 'pr') {
    if (typeof target !== 'string' || !/^[1-9]\d{0,8}$/.test(target)) return 'Enter a GitHub pull request number.';
  } else if (target !== undefined) return 'Unexpected review target.';
  const { reviewer = defaultReviewer(author), model, effort } = options;
  if (author === 'gemini' || !CHAT_REVIEW_AGENTS.includes(author)) return 'This chat cannot apply patches.';
  if (reviewer === author || !CHAT_REVIEW_AGENTS.includes(reviewer)) return 'Choose a different reviewer agent.';
  if (model !== undefined && model !== '') {
    if (typeof model !== 'string') return 'Invalid review model.';
    const valid = reviewer === 'claude-code'
      ? MODEL_CHOICES.some(m => m.value === model) || /^claude-[a-zA-Z0-9._\-\[\]]{1,92}$/.test(model)
      : /^[a-zA-Z0-9][a-zA-Z0-9._\-\[\]]{0,99}$/.test(model);
    if (!valid) return 'Invalid review model.';
  }
  if (effort === undefined || effort === '') return;
  if (reviewer === 'gemini') return 'Invalid review effort.';
  if (reviewer === 'codex' && ['none', 'minimal'].includes(effort)) return;
  if (reviewer === 'antigravity' && effort === 'none') return;
  if (!EFFORT_CHOICES.some(e => e.value === effort)) return 'Invalid review effort.';
}
