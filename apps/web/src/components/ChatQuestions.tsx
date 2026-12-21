import { useRef, useState } from 'react';
import { CustomAnswer, payload, type DraftFile } from './AnswerFiles.tsx';
import type { ChatAnswer, ChatQuestion } from '@agentvan/shared';

export interface QuestionDraft {
  step: number;
  answers: (ChatAnswer & { files?: DraftFile[] })[];
}

const action = 'rounded-lg px-3 py-2 text-xs font-medium hover:bg-hover disabled:opacity-50';

// Drafts live in the conversation, so a blocking approval can temporarily replace the form.
export function ChatQuestions({ id, questions, disabled, drafts, decide }: {
  id: string; questions: ChatQuestion[]; disabled: boolean; drafts: Map<string, QuestionDraft>;
  decide: (allow: boolean, answers?: ChatAnswer[]) => void;
}) {
  const [draft, setDraft] = useState<QuestionDraft>(() => drafts.get(id) ?? {
    step: 0, answers: questions.map(q => ({ id: q.id, value: q.options.length ? [] : '' })),
  });
  const [reading, setReading] = useState(false);
  disabled ||= reading;
  const panel = useRef<HTMLFormElement>(null);
  const { step, answers } = draft;
  const q = questions[step]!;
  const value = answers[step]!.value;
  const last = step === questions.length - 1;
  const ready = (a: QuestionDraft['answers'][number]) => typeof a.value === 'string' ? !!a.value.trim() || !!a.files?.length : !!a.value.length;
  const canAdvance = !disabled && (last ? answers.every(ready) : ready(answers[step]!));
  function save(next: QuestionDraft) {
    drafts.set(id, next);
    setDraft(next);
  }
  function edit(value: ChatAnswer['value'], files = answers[step]!.files) {
    save({ step, answers: answers.map((a, i) => i === step ? { ...a, value, files: typeof value === 'string' ? files : undefined } : a) });
  }
  function choose(index: number) {
    if (disabled || !q.options[index]) return;
    edit(q.multiSelect && Array.isArray(value)
      ? value.includes(index) ? value.filter(i => i !== index) : [...value, index]
      : [index]);
  }
  function navigate(step: number) {
    save({ step, answers });
    panel.current?.scrollTo(0, 0);
    panel.current?.focus({ preventScroll: true });
  }
  function advance() {
    if (!canAdvance) return;
    if (last) decide(true, answers.map(({ id, value, files }) => ({ id, value, attachments: payload(files) })));
    else navigate(step + 1);
  }
  return <form aria-label="Agent question" ref={panel} tabIndex={0}
    className="mb-3 max-h-[46vh] overflow-y-auto rounded-xl border border-attention/40 bg-panel text-[13px] focus-visible:outline-accent"
    onSubmit={e => { e.preventDefault(); advance(); }}
    onKeyDown={e => {
      if (disabled || e.nativeEvent.isComposing || e.repeat || e.altKey) return;
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); advance(); return; }
      if (e.target instanceof HTMLTextAreaElement || e.metaKey || e.ctrlKey || e.shiftKey) return;
      if (/^[1-9]$/.test(e.key)) { e.preventDefault(); choose(Number(e.key) - 1); }
      if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement)) { e.preventDefault(); advance(); }
    }}>
    <div className="border-b border-border bg-attention-soft px-4 py-3">
      <div className="mb-1 flex items-center gap-2 text-xs font-medium text-muted">
        <span className="shrink-0">Question {step + 1} of {questions.length}</span>
        {q.header && <span className="truncate">· {q.header}</span>}
        <button type="button" className="ml-auto shrink-0 hover:underline" disabled={disabled}
          onClick={() => decide(false)}>{questions.length > 1 ? 'Skip all' : 'Skip'}</button>
      </div>
      <h3 aria-live="polite" className="font-semibold wrap-anywhere">{q.question}</h3>
    </div>
    <fieldset key={step} disabled={disabled} className="min-w-0 px-2 py-2">
      {q.options.length > 0 && <legend className="px-2 pt-2 text-xs text-muted">{q.multiSelect ? 'Select one or more' : 'Choose one'}</legend>}
      {q.options.map((option, i) => {
        const checked = Array.isArray(value) && value.includes(i);
        return <label key={i} className={'flex cursor-pointer items-start gap-3 rounded-lg px-2 py-2 ' + (checked ? 'bg-raised' : 'hover:bg-hover')}>
          <input type={q.multiSelect ? 'checkbox' : 'radio'} name={q.id} className="mt-0.5 shrink-0 accent-accent"
            checked={checked} onChange={() => choose(i)} />
          <span className="min-w-0 flex-1 wrap-anywhere">
            <span className="font-medium">{option.label}</span>
            {i === q.recommended && !/\(recommended\)$/i.test(option.label) && <span className="ml-2 text-xs text-done">Recommended</span>}
            {option.description && <span className="mt-0.5 block text-xs text-muted">{option.description}</span>}
          </span>
          {i < 9 && <kbd className="rounded border border-border px-1.5 text-[11px] text-faint">{i + 1}</kbd>}
        </label>;
      })}
      {q.allowCustom && (typeof value === 'string' ? <CustomAnswer value={value} edit={edit}
        files={answers[step]!.files} all={answers.flatMap(a => a.files ?? [])} change={files => edit(value, files)}
        reading={reading} busy={setReading} disabled={disabled} /> :
        <button type="button" className={action + ' text-accent'} onClick={() => edit('')}>Write a different answer</button>)}
    </fieldset>
    <div className="sticky bottom-0 flex items-center gap-2 border-t border-border bg-panel px-3 py-2">
      {step > 0 && <button type="button" disabled={disabled} className={action} onClick={() => navigate(step - 1)}>Back</button>}
      <span className="ml-auto hidden text-[11px] text-faint @min-[400px]/chat:inline">⌘ / Ctrl + Enter</span>
      <button type="submit" disabled={!canAdvance}
        className="ml-auto rounded-lg bg-accent px-3 py-2 text-xs font-semibold text-accent-text disabled:opacity-50 @min-[400px]/chat:ml-0">
        {last ? questions.length > 1 ? 'Send answers' : 'Send answer' : 'Next'}
      </button>
    </div>
  </form>;
}
