import {
  EFFORT_CHOICES,
  MAX_ACTIVE_TAB_WINDOW_MINUTES,
  MIN_ACTIVE_TAB_WINDOW_MINUTES,
  MODEL_CHOICES,
  type SettingsDTO,
  type SettingsUpdateRequest,
} from '@agentvan/shared';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api.ts';
import { useStore } from '../store.ts';
import { Icon } from './Icon.tsx';
import { IntegrationAccounts } from './IntegrationAccounts.tsx';
import { AGENTS, DISPLAY_MODES, MODES, PROFILES } from './Launcher.tsx';

type SettingsTab = 'general' | 'agents' | 'memory' | 'integrations';

const TABS: Array<{ id: SettingsTab; label: string }> = [
  { id: 'general', label: 'General' },
  { id: 'agents', label: 'Agents' },
  { id: 'memory', label: 'Memory & Summaries' },
  { id: 'integrations', label: 'Integrations' },
];

const field = 'w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-[13px] text-text';
const labelClass = 'mb-1 block text-xs font-medium text-muted';

function parseWindowMinutes(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < MIN_ACTIVE_TAB_WINDOW_MINUTES || value > MAX_ACTIVE_TAB_WINDOW_MINUTES) {
    return null;
  }
  return value;
}

function geminiKeyStatus(settings: SettingsDTO | null): string {
  if (!settings) return 'Loading…';
  if (settings.geminiApiKeySource === 'settings') return `Saved in AgentVan (${settings.geminiApiKeyMasked})`;
  if (settings.geminiApiKeySource === 'env') return `Active from GEMINI_API_KEY env (${settings.geminiApiKeyMasked})`;
  if (settings.geminiApiKeySource === 'dotenv') return `Active from ~/.gemini/.env (${settings.geminiApiKeyMasked})`;
  return 'Not configured (Gemini CLI will use its own login if signed in)';
}

/** Tabbed settings dialog opened from the left rail. Choices are saved to the daemon immediately. */
export function SettingsDialog() {
  const close = () => useStore.getState().setSettingsOpen(false);
  const storeSettings = useStore((s) => s.settings);
  const sleep = useStore((s) => s.sleep);
  const sleepBusy = useStore((s) => s.sleepBusy);
  const sleepError = useStore((s) => s.sleepError);
  const setSleepDisabled = useStore((s) => s.setSleepDisabled);
  const connected = useStore((s) => s.connected);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<SettingsTab>('general');
  const [settings, setSettings] = useState<SettingsDTO | null>(storeSettings);
  const [windowInput, setWindowInput] = useState(() =>
    storeSettings ? String(storeSettings.activeTabWindowMinutes) : '',
  );
  const [geminiKeyInput, setGeminiKeyInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    dialogRef.current?.showModal();
    api.settings().then(
      (next) => {
        setSettings(next);
        setWindowInput(String(next.activeTabWindowMinutes));
        useStore.getState().setSettings(next);
      },
      (err: unknown) => setError(err instanceof Error ? err.message : 'Could not read settings.'),
    );
  }, []);

  const update = async (change: SettingsUpdateRequest) => {
    if (!settings) return;
    const previous = settings;
    const { geminiApiKey: _key, ...visible } = change;
    setSettings({ ...settings, ...visible });
    setSaving(true);
    setError(null);
    try {
      const next = await api.updateSettings(change);
      setSettings(next);
      useStore.getState().setSettings(next);
      if (change.activeTabWindowMinutes !== undefined) setWindowInput(String(next.activeTabWindowMinutes));
      if (change.geminiApiKey !== undefined) setGeminiKeyInput('');
    } catch (err) {
      setSettings(previous);
      if (change.activeTabWindowMinutes !== undefined) setWindowInput(String(previous.activeTabWindowMinutes));
      setError(err instanceof Error ? err.message : 'Could not save setting.');
    } finally {
      setSaving(false);
    }
  };

  const parsedWindow = parseWindowMinutes(windowInput);
  const windowDirty = settings !== null && parsedWindow !== settings.activeTabWindowMinutes;

  const commitWindow = async () => {
    if (!settings || saving) return;
    const value = parseWindowMinutes(windowInput);
    if (value === null) {
      setError(`Enter a whole number between ${MIN_ACTIVE_TAB_WINDOW_MINUTES} and ${MAX_ACTIVE_TAB_WINDOW_MINUTES}.`);
      return;
    }
    if (value === settings.activeTabWindowMinutes) {
      setWindowInput(String(value));
      return;
    }
    await update({ activeTabWindowMinutes: value });
  };

  return (
    <dialog
      ref={dialogRef}
      aria-label="Settings"
      onClose={close}
      onClick={(e) => {
        if (e.target === dialogRef.current) close();
      }}
      className="m-auto max-h-[calc(100dvh-32px)] w-[min(640px,calc(100vw-32px))] overflow-hidden rounded-xl border border-border bg-panel p-0 text-text shadow-2xl backdrop:bg-black/50"
    >
      <div className="flex max-h-[calc(100dvh-32px)] flex-col">
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-5 py-3.5">
          <h2 className="text-[15px] font-semibold">Settings</h2>
          <button
            type="button"
            onClick={close}
            aria-label="Close settings"
            className="flex size-7 items-center justify-center rounded-md text-faint hover:bg-raised hover:text-text"
          >
            <Icon name="close" size={15} />
          </button>
        </header>

        <div role="tablist" aria-label="Settings sections" className="flex shrink-0 gap-1 border-b border-border bg-bg/60 px-4 py-2">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              onClick={() => setTab(item.id)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                tab === item.id
                  ? 'bg-panel text-text shadow-xs ring-1 ring-border'
                  : 'text-muted hover:bg-raised hover:text-text'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-5">
          {tab === 'general' && (
            <div className="flex flex-col gap-5">
              <fieldset>
                <legend className="mb-1.5 text-[13px] font-medium">Notifications</legend>
                <div className="flex flex-col gap-1.5">
                  {(
                    [
                      ['notifyAttention', 'When a session asks for permission, asks a question or fails'],
                      ['notifyDone', 'When a session finishes its task'],
                    ] as const
                  ).map(([key, label]) => (
                    <label key={key} className="flex items-center gap-2 text-[13px]">
                      <input
                        type="checkbox"
                        checked={settings?.[key] ?? false}
                        disabled={!settings || saving}
                        onChange={(e) => void update({ [key]: e.target.checked })}
                        className="size-3.5 shrink-0 accent-accent disabled:opacity-60"
                      />
                      {label}
                    </label>
                  ))}
                </div>
                <p className="mt-1.5 text-[11.5px] leading-snug text-faint">
                  Not shown for the session you are looking at. When no panel is open, or the browser has not been allowed
                  to notify, desktop notifications come from the daemon instead.
                </p>
              </fieldset>

              <fieldset className="border-t border-border pt-4">
                <legend className="mb-1.5 text-[13px] font-medium">Active tabs window</legend>
                <label htmlFor="settings-active-tab-window" className={labelClass}>
                  Include recently active sessions
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="settings-active-tab-window"
                    type="number"
                    min={MIN_ACTIVE_TAB_WINDOW_MINUTES}
                    max={MAX_ACTIVE_TAB_WINDOW_MINUTES}
                    step={1}
                    value={windowInput}
                    disabled={!settings || saving}
                    onChange={(e) => {
                      setWindowInput(e.target.value);
                      if (error) setError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void commitWindow();
                      }
                    }}
                    onBlur={() => void commitWindow()}
                    className={`${field} w-24 tabular-nums disabled:opacity-60`}
                  />
                  <span className="text-xs text-muted">minutes</span>
                  <button
                    type="button"
                    disabled={!settings || saving || !windowDirty || parsedWindow === null}
                    onClick={() => void commitWindow()}
                    className="shrink-0 rounded-md border border-border bg-raised px-3 py-1.5 text-xs font-medium text-text hover:bg-hover disabled:opacity-50"
                  >
                    Save
                  </button>
                </div>
                <p className="mt-1.5 text-[11.5px] leading-snug text-faint">
                  The "Active" tab filter shows currently working sessions as well as finished sessions active within this
                  window. Set to 0 to show only currently working sessions.
                </p>
              </fieldset>

              {sleep?.supported && (
                <fieldset className="border-t border-border pt-4">
                  <legend className="mb-1.5 text-[13px] font-medium">System sleep (macOS)</legend>
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-[13px] text-text">Prevent system sleep</div>
                      <div className="font-mono text-[11px] text-faint">
                        {sleepBusy ? 'Updating…' : `pmset disablesleep ${sleep.sleepDisabled ? '1' : '0'}`}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={sleep.sleepDisabled}
                      aria-label="Prevent system sleep"
                      disabled={!connected || sleepBusy}
                      onClick={() => void setSleepDisabled(!sleep.sleepDisabled)}
                      className={`flex h-5 w-9 shrink-0 items-center rounded-full border px-0.5 transition-colors disabled:opacity-50 ${
                        sleep.sleepDisabled ? 'border-accent bg-accent' : 'border-border bg-raised'
                      }`}
                    >
                      <span
                        className={`size-3.5 rounded-full transition-transform ${
                          sleep.sleepDisabled ? 'translate-x-4 bg-accent-text' : 'bg-muted'
                        }`}
                      />
                    </button>
                  </div>
                  <p className="mt-1.5 text-[11.5px] leading-snug text-faint">
                    Runs <code className="font-mono">sudo pmset -a disablesleep</code> (prompts for admin password).
                    Prevents sleep even when a laptop lid is closed—remember to turn this off before putting your Mac in a
                    bag.
                  </p>
                  {sleepError && (
                    <p role="alert" className="mt-1.5 text-xs text-error">
                      {sleepError}
                    </p>
                  )}
                </fieldset>
              )}
            </div>
          )}

          {tab === 'agents' && (
            <div className="flex flex-col gap-5">
              <fieldset>
                <legend className="mb-1.5 text-[13px] font-medium">New session defaults</legend>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <SettingSelect
                    id="settings-launch-agent"
                    label="Default agent"
                    value={settings?.launchAgent}
                    disabled={!settings || saving}
                    options={AGENTS}
                    onChange={(value) => void update({ launchAgent: value as SettingsDTO['launchAgent'] })}
                  />
                  <SettingSelect
                    id="settings-launch-mode"
                    label="Permission mode"
                    value={settings?.launchPermissionMode}
                    disabled={!settings || saving}
                    options={MODES[settings?.launchAgent ?? 'claude-code']}
                    onChange={(value) =>
                      void update({ launchPermissionMode: value as SettingsDTO['launchPermissionMode'] })
                    }
                  />
                </div>
                <p className="mt-1.5 text-[11.5px] leading-snug text-faint">
                  Preselected when opening "New session". Permission mode applies across every agent; you can override it
                  per session.
                </p>
              </fieldset>

              <fieldset className="border-t border-border pt-4">
                <legend className="mb-1.5 text-[13px] font-medium">Claude Code defaults</legend>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <SettingSelect
                    id="settings-launch-model"
                    label="Model"
                    value={settings?.launchModel}
                    disabled={!settings || saving}
                    options={[{ value: '', label: 'CLI default' }, ...MODEL_CHOICES]}
                    onChange={(value) => void update({ launchModel: value })}
                  />
                  <SettingSelect
                    id="settings-launch-effort"
                    label="Effort"
                    value={settings?.launchEffort}
                    disabled={!settings || saving}
                    options={[{ value: '', label: 'CLI default' }, ...EFFORT_CHOICES]}
                    onChange={(value) => void update({ launchEffort: value })}
                  />
                  <SettingSelect
                    id="settings-launch-profile"
                    label="Load profile"
                    value={settings?.launchProfile}
                    disabled={!settings || saving}
                    options={PROFILES.map((p) => ({ value: p.value, label: `${p.label} (~${p.tokens})` }))}
                    onChange={(value) => void update({ launchProfile: value as SettingsDTO['launchProfile'] })}
                  />
                </div>
                {settings && (
                  <p className="mt-1.5 text-[11.5px] leading-snug text-faint">
                    {PROFILES.find((p) => p.value === settings.launchProfile)?.hint}
                  </p>
                )}
              </fieldset>

              <fieldset className="border-t border-border pt-4">
                <legend className="mb-1.5 text-[13px] font-medium">OpenAI Codex</legend>
                <div className="max-w-xs">
                  <SettingSelect
                    id="settings-launch-codex-display"
                    label="Terminal display mode"
                    value={settings?.launchCodexDisplayMode}
                    disabled={!settings || saving}
                    options={DISPLAY_MODES}
                    onChange={(value) =>
                      void update({ launchCodexDisplayMode: value as SettingsDTO['launchCodexDisplayMode'] })
                    }
                  />
                </div>
              </fieldset>

              <fieldset className="border-t border-border pt-4">
                <legend className="mb-1.5 text-[13px] font-medium">Google Gemini CLI</legend>
                <label htmlFor="settings-gemini-api-key" className={labelClass}>
                  Gemini API key (optional if signed in via Gemini CLI OAuth)
                </label>
                <div className="flex gap-2">
                  <input
                    id="settings-gemini-api-key"
                    type="password"
                    autoComplete="off"
                    value={geminiKeyInput}
                    disabled={!settings || saving}
                    onChange={(e) => setGeminiKeyInput(e.target.value)}
                    placeholder={settings?.geminiApiKeyMasked ? 'Enter new key to replace…' : 'AIza…'}
                    className={`${field} min-w-0 flex-1 font-mono text-xs disabled:opacity-60`}
                  />
                  <button
                    type="button"
                    disabled={!settings || saving || !geminiKeyInput.trim()}
                    onClick={() => void update({ geminiApiKey: geminiKeyInput.trim() })}
                    className="shrink-0 rounded-md border border-border bg-raised px-3 py-1.5 text-xs font-medium text-text hover:bg-hover disabled:opacity-50"
                  >
                    Save
                  </button>
                  {settings?.geminiApiKeySource === 'settings' && (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void update({ geminiApiKey: '' })}
                      className="shrink-0 rounded-md border border-border px-2.5 py-1.5 text-xs text-muted hover:bg-raised hover:text-error disabled:opacity-50"
                    >
                      Clear
                    </button>
                  )}
                </div>
                <p className="mt-1.5 text-[11.5px] leading-snug text-muted">{geminiKeyStatus(settings)}</p>
                <p className="mt-1 text-[11.5px] leading-snug text-faint">
                  Passed as <code className="font-mono">GEMINI_API_KEY</code> when launching Gemini CLI sessions. Saved
                  locally and never exposed back in plain text.
                </p>
              </fieldset>
            </div>
          )}

          {tab === 'memory' && (
            <div className="flex flex-col gap-5">
              <fieldset>
                <legend className="mb-1.5 text-[13px] font-medium">Memory approval queue</legend>
                <label className="flex items-center gap-2 text-[13px]">
                  <input
                    type="checkbox"
                    checked={settings?.memoryRequireApproval ?? true}
                    disabled={!settings || saving}
                    onChange={(e) => void update({ memoryRequireApproval: e.target.checked })}
                    className="size-3.5 shrink-0 accent-accent disabled:opacity-60"
                  />
                  Require approval before applying memory changes
                </label>
                <p className="mt-1.5 text-[11.5px] leading-snug text-faint">
                  When enabled, additions, edits, and deletions from agents and session extraction wait in the review
                  queue. When disabled, they apply immediately; deleted entries are archived and can still be restored.
                </p>
              </fieldset>

              <fieldset className="border-t border-border pt-4">
                <legend className="mb-1.5 text-[13px] font-medium">Session handoff summaries</legend>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor="settings-handoff-model" className={labelClass}>
                      Claude model
                    </label>
                    <select
                      id="settings-handoff-model"
                      value={settings?.handoffModel ?? ''}
                      disabled={!settings || saving}
                      onChange={(e) => void update({ handoffModel: e.target.value })}
                      className={`${field} disabled:opacity-60`}
                    >
                      {!settings && <option value="">Loading…</option>}
                      {MODEL_CHOICES.map((m) => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="settings-handoff-effort" className={labelClass}>
                      Effort
                    </label>
                    <select
                      id="settings-handoff-effort"
                      value={settings?.handoffEffort ?? ''}
                      disabled={!settings || saving}
                      onChange={(e) => void update({ handoffEffort: e.target.value })}
                      className={`${field} disabled:opacity-60`}
                    >
                      {!settings && <option value="">Loading…</option>}
                      {EFFORT_CHOICES.map((m) => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <p className="mt-1.5 text-[11.5px] leading-snug text-faint">
                  Used when clicking "New session from summary" to carry open work into a fresh session. Automatic
                  background summarization and handoff summaries require the <code className="font-mono">claude</code> CLI
                  to be installed.
                </p>
              </fieldset>
            </div>
          )}

          {tab === 'integrations' && <IntegrationAccounts standalone />}

          {error && (
            <p role="alert" className="mt-4 text-xs text-error">
              {error}
            </p>
          )}
        </div>

        <footer className="flex shrink-0 justify-end border-t border-border px-5 py-3">
          <button
            type="button"
            onClick={close}
            autoFocus
            className="rounded-md bg-accent px-3.5 py-1.5 text-xs font-semibold text-accent-text hover:opacity-90"
          >
            Done
          </button>
        </footer>
      </div>
    </dialog>
  );
}

function SettingSelect({
  id,
  label,
  value,
  disabled,
  options,
  onChange,
}: {
  id: string;
  label: string;
  value: string | undefined;
  disabled: boolean;
  options: ReadonlyArray<{ value: string; label: string }>;
  onChange(value: string): void;
}) {
  return (
    <div>
      <label htmlFor={id} className={labelClass}>
        {label}
      </label>
      <select
        id={id}
        value={value ?? ''}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className={`${field} disabled:opacity-60`}
      >
        {value === undefined && <option value="">Loading…</option>}
        {options.map((o) => (
          <option key={o.value || 'default'} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}
