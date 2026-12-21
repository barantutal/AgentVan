import React, { useState } from 'react';
import type { PhoneQuestion, PhoneSession } from '@agentvan/shared';

export function AnswerQuestions({
  questions,
  disabled,
  send,
}: {
  questions: PhoneQuestion[];
  disabled: boolean;
  send: (answers: (number[] | string)[]) => void;
}) {
  const [answers, setAnswers] = useState<(number[] | string)[]>(() => questions.map((q) => q.options.length ? [] : ''));
  const update = (index: number, value: number[] | string) =>
    setAnswers((old) => old.map((a, i) => (i === index ? value : a)));
  const complete = answers.every((a) => (typeof a === 'string' ? a.trim().length > 0 : a.length > 0));
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (complete && !disabled) send(answers);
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
                    <strong>{o.label}</strong>
                    {o.description && <span>{o.description}</span>}
                  </span>
                </label>
              );
            })}
            {typeof answer === 'string' ? (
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
              <button type="button" className="custom" onClick={() => update(i, '')}>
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
  chat = false,
  session,
  disabled,
  send,
}: {
  chat?: boolean;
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
        {chat ? null : 'Continue this session'}
        <textarea
          value={draft}
          rows={chat ? 2 : 3}
          aria-label={chat ? 'Message' : undefined}
          maxLength={1000}
          disabled={disabled}
          placeholder="What should the agent do next?"
          onChange={(e) => setDraft(e.target.value.replace(/[\r\n\t]+/g, ' '))}
        />
      </label>
      <div className="actions">
        <span>{command ? 'Use plain text only.' : draft.length + ' / 1,000'}</span>
        <button className="primary" disabled={!text || command || disabled}>
          {chat ? 'Send' : 'Send message'}
        </button>
      </div>
    </form>
  );
}
