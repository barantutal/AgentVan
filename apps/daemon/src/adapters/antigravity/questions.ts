import { randomUUID } from 'node:crypto';
import type { ChatQuestion, PhoneChatRequest } from '@agentvan/shared';

type RecordObj = Record<string, unknown>;

const isRecord = (value: unknown): value is RecordObj =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const nonEmpty = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const bound = (value: string, max: number) =>
  value.length <= max ? value : `${value.slice(0, max - 3)}...`;

const ASK_QUESTION_ID = /^q\d+$/;
const SECRET_KEYS = ['isSecret', 'is_secret', 'secret'] as const;

function hasSecretFlag(obj: RecordObj): boolean {
  if (obj.format === 'password') return true;
  return SECRET_KEYS.some(key => obj[key] === true);
}

/**
 * Antigravity native interactive choices arrive over `session/request_permission`
 * with `toolCall.toolCallId` prefixed by `interaction_`. They are user questions, not tool approvals.
 */
export function isInteractionQuestion(params: unknown): boolean {
  if (!isRecord(params) || !isRecord(params.toolCall)) return false;
  return typeof params.toolCall.toolCallId === 'string' &&
    params.toolCall.toolCallId.startsWith('interaction_');
}

export interface InteractionQuestionExtraction {
  request: Extract<PhoneChatRequest, { tool: 'AskUserQuestion' }>;
  respond: (allow: boolean, answers?: string[][]) => object;
}

export function extractInteractionQuestion(params: unknown): InteractionQuestionExtraction | undefined {
  if (!isInteractionQuestion(params)) return;
  const p = params as RecordObj;
  const toolCall = p.toolCall as RecordObj;
  if (!Array.isArray(p.options) || !p.options.length || p.options.length > 20) return;

  const optionIds = new Set<string>();
  const labelToOptionId = new Map<string, string>();
  const baseLabels: string[] = [];
  const rawOptions: { optionId: string; rawLabel: string }[] = [];

  for (const entry of p.options) {
    if (!isRecord(entry) || !nonEmpty(entry.optionId) || optionIds.has(entry.optionId)) return;
    optionIds.add(entry.optionId);
    const rawLabel = nonEmpty(entry.name) ? bound(entry.name.trim(), 512) : entry.optionId.trim();
    baseLabels.push(rawLabel);
    rawOptions.push({ optionId: entry.optionId, rawLabel });
  }

  const counts = new Map<string, number>();
  for (const label of baseLabels) counts.set(label, (counts.get(label) ?? 0) + 1);
  const used = new Set<string>(baseLabels.filter(label => counts.get(label) === 1));

  const options: ChatQuestion['options'] = [];
  let recommended: number | undefined;
  for (const [index, entry] of rawOptions.entries()) {
    let label = entry.rawLabel;
    if ((counts.get(label) ?? 0) > 1) {
      let suffix = index + 1;
      label = `${entry.rawLabel} (${suffix})`;
      while (used.has(label)) {
        suffix += 1;
        label = `${entry.rawLabel} (${suffix})`;
      }
    }
    used.add(label);
    labelToOptionId.set(label, entry.optionId);
    if (/\(recommended\)\s*$/i.test(label)) recommended = options.length;
    options.push({ label });
  }

  const title = nonEmpty(toolCall.title) ? bound(toolCall.title.trim(), 4000) : 'Choose an option.';
  const question: ChatQuestion = {
    id: String(toolCall.toolCallId),
    header: 'Question',
    question: title,
    options,
    recommended,
    multiSelect: false,
    allowCustom: false,
  };

  return {
    request: { id: randomUUID(), tool: 'AskUserQuestion', questions: [question] },
    respond(allow, answers) {
      if (!allow) return { outcome: { outcome: 'cancelled' } };
      const chosen = answers?.[0]?.[0];
      const optionId = chosen ? (labelToOptionId.get(chosen) ?? (optionIds.has(chosen) ? chosen : undefined)) : undefined;
      if (!optionId) return { outcome: { outcome: 'cancelled' } };
      return { outcome: { outcome: 'selected', optionId } };
    },
  };
}

interface ChoiceEntry {
  const: string;
  title?: string;
  description?: string;
}

function parseChoiceEntries(property: RecordObj): { entries: ChoiceEntry[]; multiSelect: boolean } | undefined {
  if (property.type === 'string') {
    if (Array.isArray(property.oneOf) && property.oneOf.length > 0) {
      const entries: ChoiceEntry[] = [];
      for (const raw of property.oneOf) {
        if (!isRecord(raw) || typeof raw.const !== 'string') return;
        entries.push({
          const: raw.const,
          title: typeof raw.title === 'string' ? raw.title : undefined,
          description: typeof raw.description === 'string' ? raw.description : undefined,
        });
      }
      return { entries, multiSelect: false };
    }
    if (Array.isArray(property.enum) && property.enum.length > 0 && property.enum.every(v => typeof v === 'string')) {
      return { entries: property.enum.map(v => ({ const: v })), multiSelect: false };
    }
    return;
  }
  if (property.type === 'array' && isRecord(property.items)) {
    const items = property.items;
    if (Array.isArray(items.anyOf) && items.anyOf.length > 0) {
      const entries: ChoiceEntry[] = [];
      for (const raw of items.anyOf) {
        if (!isRecord(raw) || typeof raw.const !== 'string') return;
        entries.push({
          const: raw.const,
          title: typeof raw.title === 'string' ? raw.title : undefined,
          description: typeof raw.description === 'string' ? raw.description : undefined,
        });
      }
      return { entries, multiSelect: true };
    }
    if (items.type === 'string' && Array.isArray(items.enum) && items.enum.length > 0 && items.enum.every(v => typeof v === 'string')) {
      return { entries: items.enum.map(v => ({ const: v })), multiSelect: true };
    }
  }
}

function buildDistinctOptions(entries: readonly ChoiceEntry[]) {
  const baseLabels = entries.map(entry => {
    const titled = entry.title?.trim();
    if (titled) return bound(titled, 512);
    const raw = entry.const.trim();
    return bound(raw || JSON.stringify(entry.const), 512);
  });
  const counts = new Map<string, number>();
  for (const label of baseLabels) counts.set(label, (counts.get(label) ?? 0) + 1);
  const used = new Set<string>(baseLabels.filter(label => counts.get(label) === 1));

  const labelToConst = new Map<string, string>();
  let recommended: number | undefined;
  const options: ChatQuestion['options'] = entries.map((entry, index) => {
    const base = baseLabels[index]!;
    let label = base;
    if ((counts.get(base) ?? 0) > 1) {
      let suffix = index + 1;
      label = `${base} (${suffix})`;
      while (used.has(label)) {
        suffix += 1;
        label = `${base} (${suffix})`;
      }
    }
    used.add(label);
    labelToConst.set(label, entry.const);
    if (/\(recommended\)\s*$/i.test(label)) recommended = index;
    const description = entry.description?.trim();
    return { label, ...(description && description !== label ? { description: bound(description, 1000) } : {}) };
  });
  return { options, labelToConst, recommended };
}

function isOtherCompanion(property: unknown): boolean {
  if (!isRecord(property) || property.type !== 'string') return false;
  if (property.enum !== undefined || property.oneOf !== undefined) return false;
  return true;
}

type FieldMeta =
  | { kind: 'choice'; multiSelect: boolean; labelToConst: Map<string, string>; otherId?: string }
  | { kind: 'boolean' }
  | { kind: 'number'; integer: boolean }
  | { kind: 'text' };

export interface ElicitationExtraction {
  request: Extract<PhoneChatRequest, { tool: 'AskUserQuestion' }>;
  respond: (allow: boolean, answers?: string[][]) => object;
}

/**
 * Normalizes ACP `elicitation/create` (`mode: "form"`) into AgentVan's `AskUserQuestion` format.
 * Handles Antigravity's `ask_question` schema (`q1..qN` + `qN_other`, 1-based string `const` values,
 * lexical key sorting) as well as generic ACP form schemas (text, enum, boolean, number/integer).
 */
export function extractElicitationQuestions(params: unknown): ElicitationExtraction | undefined {
  if (!isRecord(params) || params.mode !== 'form') return;
  if (!isRecord(params.requestedSchema) || !isRecord(params.requestedSchema.properties)) return;
  if (JSON.stringify(params).length > 64_000) return;

  const properties = params.requestedSchema.properties;
  const message = nonEmpty(params.message) ? bound(params.message.trim(), 4000) : 'Answer the question.';
  const rawRequired = Array.isArray(params.requestedSchema.required)
    ? new Set(params.requestedSchema.required.filter((id): id is string => typeof id === 'string'))
    : new Set<string>();

  const keys = Object.keys(properties);
  if (!keys.length) return;

  // Reject any secret/password field rather than exposing a partial or sensitive form.
  for (const key of keys) {
    const prop = properties[key];
    if (!isRecord(prop) || hasSecretFlag(prop)) return;
  }

  // Fold optional `<id>_other` / `<id>__other` free-text companion fields into their choice question.
  const companions = new Map<string, string>();
  const folded = new Set<string>();
  for (const key of keys) {
    const prop = properties[key] as RecordObj;
    const choice = parseChoiceEntries(prop);
    if (!choice) continue;
    const candidate = [`${key}_other`, `${key}__other`].find(
      name => Object.hasOwn(properties, name) && isOtherCompanion(properties[name]) && !rawRequired.has(name),
    );
    if (candidate) {
      companions.set(key, candidate);
      folded.add(candidate);
    }
  }

  let visibleKeys = keys.filter(key => !folded.has(key));
  if (!visibleKeys.length || visibleKeys.length > 8) return;

  // agy sends `ask_question` fields in lexical order (`q1, q10, q2`); sort numerically.
  if (visibleKeys.every(key => ASK_QUESTION_ID.test(key))) {
    visibleKeys = visibleKeys.slice().sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  }

  const questions: ChatQuestion[] = [];
  const meta = new Map<string, FieldMeta>();

  for (const [index, id] of visibleKeys.entries()) {
    const prop = properties[id] as RecordObj;
    const title = nonEmpty(prop.title) ? bound(prop.title.trim(), 4000) : undefined;
    const description = nonEmpty(prop.description) ? bound(prop.description.trim(), 4000) : undefined;
    const isAskQ = ASK_QUESTION_ID.test(id);
    const questionText = isAskQ && title && !description ? title : (description ?? title ?? message);
    const header = isAskQ && title && !description ? `Question ${index + 1}` : (title && title !== questionText ? bound(title, 120) : undefined);

    const choice = parseChoiceEntries(prop);
    if (choice) {
      const { options, labelToConst, recommended } = buildDistinctOptions(choice.entries);
      if (!options.length) return;
      const otherId = companions.get(id);
      meta.set(id, { kind: 'choice', multiSelect: choice.multiSelect, labelToConst, otherId });
      questions.push({
        id,
        header,
        question: questionText,
        options,
        recommended,
        multiSelect: choice.multiSelect,
        allowCustom: otherId !== undefined,
      });
      continue;
    }

    if (prop.type === 'boolean') {
      meta.set(id, { kind: 'boolean' });
      questions.push({
        id,
        header,
        question: questionText,
        options: [
          { label: 'Yes', description: 'true' },
          { label: 'No', description: 'false' },
        ],
        multiSelect: false,
        allowCustom: false,
      });
      continue;
    }

    if (prop.type === 'number' || prop.type === 'integer') {
      meta.set(id, { kind: 'number', integer: prop.type === 'integer' });
      questions.push({
        id,
        header,
        question: questionText,
        options: [],
        multiSelect: false,
        allowCustom: true,
      });
      continue;
    }

    if (prop.type === 'string') {
      meta.set(id, { kind: 'text' });
      questions.push({
        id,
        header,
        question: questionText,
        options: [],
        multiSelect: false,
        allowCustom: true,
      });
      continue;
    }

    return;
  }

  return {
    request: { id: randomUUID(), tool: 'AskUserQuestion', questions },
    respond(allow, answers) {
      if (!allow || !answers) return { action: 'cancel' };
      const content: Record<string, string | number | boolean | string[]> = {};
      for (const [index, question] of questions.entries()) {
        const values = answers[index];
        const field = meta.get(question.id);
        if (!field || !values || !values.length) {
          if (rawRequired.has(question.id)) return { action: 'cancel' };
          continue;
        }
        if (field.kind === 'choice') {
          if (field.multiSelect) {
            const selected: string[] = [];
            const extra: string[] = [];
            for (const value of values) {
              const mapped = field.labelToConst.get(value);
              if (mapped !== undefined) {
                if (!selected.includes(mapped)) selected.push(mapped);
              } else if (value.trim()) {
                extra.push(value);
              }
            }
            if (selected.length) content[question.id] = selected;
            if (extra.length && field.otherId) content[field.otherId] = extra.join('\n');
            if (!selected.length && !extra.length && rawRequired.has(question.id)) return { action: 'cancel' };
          } else {
            const single = values[0]!;
            const mapped = field.labelToConst.get(single);
            if (mapped !== undefined) {
              content[question.id] = mapped;
            } else if (field.otherId && single.trim()) {
              content[field.otherId] = single;
            } else if (rawRequired.has(question.id)) {
              return { action: 'cancel' };
            }
          }
        } else if (field.kind === 'boolean') {
          const single = values[0]!.trim().toLowerCase();
          if (single === 'yes' || single === 'true') content[question.id] = true;
          else if (single === 'no' || single === 'false') content[question.id] = false;
          else if (rawRequired.has(question.id)) return { action: 'cancel' };
        } else if (field.kind === 'number') {
          const parsed = Number(values[0]!.trim());
          if (!Number.isFinite(parsed) || (field.integer && !Number.isInteger(parsed))) {
            return { action: 'cancel' };
          }
          content[question.id] = parsed;
        } else {
          content[question.id] = values[0]!;
        }
      }
      return { action: 'accept', content };
    },
  };
}
