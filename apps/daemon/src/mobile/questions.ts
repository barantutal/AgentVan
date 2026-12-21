import type { PhoneQuestion } from '@agentvan/shared';

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim();

// The phone identifies answers by question text, so ambiguous or unsupported forms stay on desktop.
export function parseQuestions(input: unknown, agent = 'claude-code'): PhoneQuestion[] | undefined {
  if (!record(input) || !Array.isArray(input.questions) || !input.questions.length || input.questions.length > 4)
    return;
  const questions: PhoneQuestion[] = [];
  for (const q of input.questions) {
    if (!record(q) || !text(q.question) || questions.some((previous) => previous.question === q.question)) return;
    if (agent === 'gemini' && (q.type === 'text' || q.type === 'yesno')) {
      if (q.multiSelect || (q.options !== undefined && (!Array.isArray(q.options) || q.options.length))) return;
      questions.push({
        question: q.question,
        multiSelect: false,
        options: q.type === 'text' ? [] : [{ label: 'Yes' }, { label: 'No' }],
      });
      continue;
    }
    if (agent === 'gemini' && q.type !== undefined && q.type !== 'choice') return;
    if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 4) return;
    const options: PhoneQuestion['options'] = [];
    for (const raw of q.options) {
      const option = agent === 'antigravity' && text(raw) ? { label: raw } : raw;
      if (!record(option) || !text(option.label) || options.some((o) => o.label === option.label) || option.preview)
        return;
      options.push({ label: option.label, description: text(option.description) ? option.description : undefined });
    }
    const multiSelect = agent === 'antigravity' ? q.is_multi_select : q.multiSelect;
    if (multiSelect !== undefined && typeof multiSelect !== 'boolean') return;
    questions.push({ question: q.question, multiSelect: multiSelect === true, options });
  }
  return questions;
}

// Accept only selections from this request or a bounded custom answer. The phone never supplies tool parameters.
export function questionAnswers(questions: PhoneQuestion[], answers: unknown) {
  if (!Array.isArray(answers) || answers.length !== questions.length) return;
  const pairs: [string, string][] = [];
  for (const [i, q] of questions.entries()) {
    const value: unknown = answers[i];
    if (text(value) && value.length <= 1000 && !/[\x00-\x08\x0b-\x1f\x7f]/.test(value)) {
      pairs.push([q.question, value.trim()]);
    } else if (
      Array.isArray(value) &&
      value.length &&
      (q.multiSelect || value.length === 1) &&
      new Set(value).size === value.length &&
      value.every((n) => Number.isInteger(n) && n >= 0 && n < q.options.length)
    ) {
      pairs.push([q.question, value.map((index) => q.options[index]!.label).join(', ')]);
    } else return;
  }
  return Object.fromEntries(pairs);
}
