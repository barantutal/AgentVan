import { useEffect, useRef, useState } from 'react';

type Recognition = {
  lang: string;
  start(): void;
  abort(): void;
  onresult(event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }): void;
  onerror(): void;
  onend(): void;
};
type Engine = new () => Recognition;
const speech = window as Window & { SpeechRecognition?: Engine; webkitSpeechRecognition?: Engine };
const Engine = speech.SpeechRecognition ?? speech.webkitSpeechRecognition;
const native = navigator.userAgent.includes('AgentVanMobile/1');

export function Dictation({ value, edit, disabled }: {
  value: string; edit: (text: string) => void; disabled: boolean;
}) {
  const current = useRef<Recognition | null>(null);
  const [listening, listen] = useState(false);
  const [error, setError] = useState('');
  const latest = useRef({ value, edit });
  latest.current = { value, edit };
  const [token] = useState(() => native ? crypto.randomUUID() : '');
  const available = useRef(!disabled);
  available.current = !disabled;
  function append(text: string) {
    if (!text || !available.current) return;
    const draft = latest.current;
    const next = draft.value + (draft.value && !/\s$/.test(draft.value) ? ' ' : '') + text;
    if (next.length > 4000) setError('Dictation too long. Shorten your draft and try again.');
    else { setError(''); draft.edit(next); }
  }
  useEffect(() => {
    if (!native) return;
    const insert = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.token === token && typeof detail.text === 'string') append(detail.text.trim());
    };
    window.addEventListener('agentvan-dictation', insert);
    return () => window.removeEventListener('agentvan-dictation', insert);
  }, [token]);
  function cancel() {
    const active = current.current;
    current.current = null;
    active?.abort();
    listen(false);
  }
  useEffect(() => {
    const hide = () => { if (document.hidden) cancel(); };
    document.addEventListener('visibilitychange', hide);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      cancel();
    };
  }, []);
  useEffect(() => { if (disabled) cancel(); }, [disabled]);
  if (native) return <span data-voice={disabled ? undefined : token}>
    {error && <small role="alert">{error}</small>}
  </span>;
  if (!Engine) return null;
  function start() {
    if (!Engine || current.current || !window.confirm(
      'Your browser may send audio to its speech service. Dictate into your draft using the device language?')) return;
    setError('');
    try {
      const mic = new Engine();
      current.current = mic;
      mic.lang = navigator.language;
      mic.onresult = event => {
        if (current.current !== mic) return;
        const text = Array.from(event.results, result => result[0]?.transcript).join(' ').trim();
        append(text);
      };
      mic.onerror = () => {
        if (current.current === mic) {
          setError('Could not transcribe. Check microphone access or use keyboard dictation.');
          cancel();
        }
      };
      mic.onend = () => {
        if (current.current === mic) { current.current = null; listen(false); }
      };
      listen(true);
      mic.start();
    } catch {
      cancel();
      setError('Use keyboard dictation on this device.');
    }
  }
  return <>
    <button type="button" className="custom" disabled={disabled} aria-pressed={listening}
      onClick={listening ? cancel : start}>{listening ? 'Cancel dictation' : 'Dictate'}</button>
    {error && <small role="alert">{error}</small>}
  </>;
}
