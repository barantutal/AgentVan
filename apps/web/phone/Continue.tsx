import React, { useLayoutEffect, useState } from 'react';
import { phoneAnswers } from '../src/chatDrafts.ts';
import { CustomAnswer, type DraftFile } from '../src/components/AnswerFiles.tsx';
import type { PhoneQuestion, PhoneSession } from '@agentvan/shared';

export function AnswerQuestions({
  questions, attachments, draftKey, requestId,
  disabled,
  send,
}: {
  questions: (PhoneQuestion & { allowCustom?: boolean; recommended?: number })[];
  disabled: boolean;
  attachments?: boolean;
  draftKey?: string;
  requestId?: string;
  send: (answers: (number[] | string)[], files: Record<number, DraftFile[]>) => void;
}) {
  const saved = draftKey && requestId ? phoneAnswers.get(draftKey)?.get(requestId) : undefined;
  const [answers, setAnswers] = useState<(number[] | string)[]>(() => saved?.answers ?? questions.map((q) => q.options.length ? [] : ''));
  const [files, setFiles] = useState<Record<number, DraftFile[]>>(saved?.files ?? {});
  useLayoutEffect(() => {
    if (!draftKey || !requestId) return;
    const drafts = phoneAnswers.get(draftKey) ?? new Map();
    drafts.set(requestId, { answers, files });
    phoneAnswers.set(draftKey, drafts);
  }, [draftKey, requestId, answers, files]);
  const [reading, setReading] = useState(false);
  disabled ||= reading;
  const update = (index: number, value: number[] | string) => {
    if (typeof value !== 'string') setFiles(old => ({ ...old, [index]: [] }));
    setAnswers((old) => old.map((a, i) => (i === index ? value : a)));
  };
  const complete = answers.every((a, i) => (typeof a === 'string' ? a.trim().length > 0 || !!files[i]?.length : a.length > 0));
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (complete && !disabled) send(answers, files);
      }}
    >
      {questions.map((q, i) => {
        const answer = answers[i]!;
        return (
          <fieldset key={i} disabled={disabled} className="question">
            <legend>{q.question}</legend>
            {q.options.length > 0 && <small>{q.multiSelect ? 'Select one or more' : 'Choose one'}</small>}
            {q.options.map((o, j) => {
              const selected = Array.isArray(answer) && answer.includes(j);
              return (
                <label key={j} className={selected ? 'option selected' : 'option'}>
                  <input
                    type={q.multiSelect ? 'checkbox' : 'radio'}
                    name={'question-' + i}
                    checked={selected}
                    onChange={() =>
                      update(
                        i,
                        q.multiSelect && Array.isArray(answer)
                          ? selected
                            ? answer.filter((n) => n !== j)
                            : [...answer, j]
                          : [j],
                      )
                    }
                  />
                  <span>
                    <strong>{o.label}{q.recommended === j && !/\(recommended\)$/i.test(o.label) && ' · Recommended'}</strong>
                    {o.description && <span>{o.description}</span>}
                  </span>
                </label>
              );
            })}
            {typeof answer === 'string' && attachments ? (
              <CustomAnswer value={answer} edit={value => update(i, value)} files={files[i]} all={Object.values(files).flat()}
                change={next => setFiles(old => ({ ...old, [i]: next }))} reading={reading} busy={setReading} disabled={disabled} />
            ) : typeof answer === 'string' ? (
              <label>
                {q.options.length ? 'Custom answer' : 'Your answer'}
                <textarea
                  autoFocus
                  rows={2}
                  maxLength={1000}
                  value={answer}
                  onChange={(e) => update(i, e.target.value)}
                />
              </label>
            ) : (
              q.allowCustom !== false && <button type="button" className="custom" onClick={() => update(i, '')}>
                Write a different answer
              </button>
            )}
          </fieldset>
        );
      })}
      <button className="primary" disabled={!complete || disabled}>
        Send {questions.length === 1 ? 'answer' : 'answers'}
      </button>
    </form>
  );
}

export function Continue({
  session,
  disabled,
  send,
}: {
  session: Pick<PhoneSession, 'action'>;
  disabled: boolean;
  send: (text?: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState('');
  const [confirm, setConfirm] = useState(false);
  if (!session.action) return null;
  if (session.action.kind === 'stop')
    return confirm ? (
      <div className="stop">
        <p>Interrupt this turn? The session will stay open. Changes already made will remain.</p>
        <div className="actions">
          <button disabled={disabled} onClick={() => setConfirm(false)}>
            Cancel
          </button>
          <button
            disabled={disabled}
            className="reject"
            onClick={() => {
              setConfirm(false);
              void send();
            }}
          >
            Stop turn
          </button>
        </div>
      </div>
    ) : (
      <button className="stop" disabled={disabled} onClick={() => setConfirm(true)}>
        Stop current turn
      </button>
    );
  const text = draft.trim();
  const command = /^[!/?#\\]/.test(text.normalize('NFKC')) || text.endsWith('\\');
  return (
    <form
      className="compose"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!text || command || disabled) return;
        if (await send(text)) setDraft('');
      }}
    >
      <label>
        Continue this session
        <textarea
          value={draft}
          rows={3}
          maxLength={1000}
          disabled={disabled}
          placeholder="What should the agent do next?"
          onChange={(e) => setDraft(e.target.value.replace(/[\r\n\t]+/g, ' '))}
        />
      </label>
      <div className="actions">
        <span>{command ? 'Use plain text only.' : draft.length + ' / 1,000'}</span>
        <button className="primary" disabled={!text || command || disabled}>
          Send message
        </button>
      </div>
    </form>
  );
}
