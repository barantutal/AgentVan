import { phoneChatText } from '@agentvan/shared';

export type PromptTemplate = { name: string; prompt: string };

export const starters: PromptTemplate[] = [
  { name: 'Review diff', prompt: 'Review staged and unstaged changes for bugs and regressions. Report findings by severity with file and line references. Do not edit files.' },
  { name: 'Run tests', prompt: 'Find and run the project’s test suite. Summarize the results and explain any failures. Do not change the source code.' },
  { name: 'Git recap', prompt: 'Summarize the last five commits in plain language. Highlight user-visible changes and any migration steps.' },
];

// Templates are shared between terminal and chat launchers. Accept plain text safe for both.
export function templateError({ name, prompt }: PromptTemplate, others: PromptTemplate[]) {
  if (!name.trim() || name.length > 40 || /[\p{Cc}\p{Cf}]/u.test(name)) return 'Use a name of 1–40 characters.';
  if ([...starters, ...others].some(item => item.name.toLowerCase() === name.trim().toLowerCase())) {
    return 'Choose a different template name.';
  }
  if (prompt.length > 4000) return 'Shorten the prompt to 4,000 characters.';
  if (!phoneChatText(prompt) || /[\t\r]/.test(prompt) || prompt.trim().normalize('NFKC').startsWith('-')) {
    return 'Enter a plain text prompt without CLI commands or tabs.';
  }
}

export function readTemplates(raw: string | null): PromptTemplate[] {
  const templates: PromptTemplate[] = [];
  if (!raw) return templates;
  try {
    const items = JSON.parse(raw);
    if (Array.isArray(items)) {
      for (const item of items) {
        if (typeof item?.name !== 'string' || typeof item.prompt !== 'string' || templateError(item, templates)) continue;
        templates.push({ name: item.name.trim(), prompt: item.prompt.trim() });
      }
    }
  } catch { /* Corrupt storage must not prevent starting a session. */ }
  return templates;
}
