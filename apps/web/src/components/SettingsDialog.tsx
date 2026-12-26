import {
  CONFIGURABLE_CHAT_AGENTS,
  EFFORT_CHOICES,
  MAX_ACTIVE_TAB_WINDOW_MINUTES,
  MIN_ACTIVE_TAB_WINDOW_MINUTES,
  MODEL_CHOICES,
  projectModeOptions,
  type AgentStatusDTO,
  type ChatToolProfile,
  type ExternalMonitoringStatusDTO,
  type LaunchAgent,
  type MemoryApprovalMode,
  type ProjectMode,
  type SettingsDTO,
  type SettingsUpdateRequest,
  type SummaryProvider,
} from '@agentvan/shared';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api.ts';
import { PermissionsSettings } from './PermissionCenter.tsx';
import { type SettingsTab, useStore } from '../store.ts';
import { modes, toolProfileOptions } from './ChatComposer.tsx';
import { Icon } from './Icon.tsx';
import { MobilePanel } from './MobilePanel.tsx';
import { IntegrationAccounts } from './IntegrationAccounts.tsx';
import { AGENTS, DISPLAY_MODES, MODES, PROFILES } from './Launcher.tsx';
import { UpdatesPanel } from './UpdatesPanel.tsx';
import { hasUpdateIndicator, useUpdateStore } from '../updates.ts';

const baseTabs: ReadonlyArray<{ id: SettingsTab; label: string }> = [
  { id: 'general', label: 'General' },
  { id: 'agents', label: 'Agents' },
  { id: 'summaries', label: 'Memory & Summaries' },
  { id: 'permissions', label: 'Permissions' },
  { id: 'integrations', label: 'Integrations' },
  { id: 'mobile', label: 'Mobile approvals' },
];

const field = 'w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-[13px] text-text';
const labelClass = 'mb-1 block text-xs font-medium text-muted';

function parseIntegerInRange(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < min || value > max) {
    return null;
  }
  return value;
}

const parseWindowMinutes = (raw: string) =>
  parseIntegerInRange(raw, MIN_ACTIVE_TAB_WINDOW_MINUTES, MAX_ACTIVE_TAB_WINDOW_MINUTES);
const SUMMARY_PROVIDER_LABELS: ReadonlyArray<{ value: SummaryProvider; label: string }> = [
  { value: 'auto', label: 'Auto (first installed CLI)' },
  { value: 'claude-code', label: 'Claude Code' },
  { value: 'codex', label: 'OpenAI Codex' },
  { value: 'gemini', label: 'Google Gemini CLI' },
  { value: 'antigravity', label: 'Antigravity' },
];

const MEMORY_APPROVAL_OPTIONS: ReadonlyArray<{ value: MemoryApprovalMode; label: string; description: string }> = [
  {
    value: 'always',
    label: 'Always review in queue',
    description: 'All additions, edits and deletions from agents wait in the review queue.',
  },
  {
    value: 'confident',
    label: 'Auto-apply when confident (recommended)',
    description:
      'Clearly confirmed, low-risk facts and project context apply immediately. Updates to existing memories, global behavioral rules, deletions and uncertain items still wait in the review queue.',
  },
  {
    value: 'auto',
    label: 'Auto-apply all changes',
    description:
      'All additions, edits and deletions apply immediately without waiting in the review queue; deleted entries are archived and can still be restored.',
  },
];

function geminiKeyStatus(settings: SettingsDTO | null): string {
  if (!settings) return 'Loading…';
  if (settings.geminiApiKeySource === 'settings') return `Saved in AgentVan (${settings.geminiApiKeyMasked})`;
  if (settings.geminiApiKeySource === 'env') return `Active from GEMINI_API_KEY env (${settings.geminiApiKeyMasked})`;
  if (settings.geminiApiKeySource === 'dotenv') return `Active from ~/.gemini/.env (${settings.geminiApiKeyMasked})`;
  return 'Not configured (Gemini CLI will use its own login if signed in)';
}

/** Dialog opened by the settings button at the bottom left. Choices are saved to the daemon immediately. */
export function SettingsDialog({ tab }: { tab: SettingsTab }) {
  const setTab = useStore((s) => s.setSettingsTab);
  const close = () => setTab(null);
  const storeSettings = useStore((s) => s.settings);
  const launchLock = useStore(s => s.launchLock);
  const [lockBusy, setLockBusy] = useState(false);
  const [lockError, setLockError] = useState('');
  async function toggleLaunchLock() {
    if (!launchLock || lockBusy) return;
    setLockError('');
    setLockBusy(true);
    try {
      const next = await api.changeLaunchLock(!launchLock.locked, launchLock.revision);
      if (useStore.getState().launchLock?.revision === launchLock.revision) useStore.setState({ launchLock: next });
    } catch (err) {
      setLockError(err instanceof Error ? err.message : 'Could not change launch lock.');
    } finally { setLockBusy(false); }
  }
  const sleep = useStore((s) => s.sleep);
  const sleepBusy = useStore((s) => s.sleepBusy);
  const sleepError = useStore((s) => s.sleepError);
  const setSleepDisabled = useStore((s) => s.setSleepDisabled);
  const connected = useStore((s) => s.connected);
  const desktopUpdatesAvailable = useUpdateStore((s) => s.available);
  const updateStatus = useUpdateStore((s) => s.status);
  const showUpdateDot = hasUpdateIndicator(updateStatus);
  const tabs: ReadonlyArray<{ id: SettingsTab; label: string }> = desktopUpdatesAvailable
    ? [...baseTabs, { id: 'updates', label: 'Updates' }]
    : baseTabs;
  const activeTab: SettingsTab = !desktopUpdatesAvailable && tab === 'updates' ? 'general' : tab;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const selectedTabRef = useRef<HTMLButtonElement>(null);
  const [settings, setSettings] = useState<SettingsDTO | null>(storeSettings);
  const [agentStatuses, setAgentStatuses] = useState<AgentStatusDTO[] | null>(null);
  const [externalMonitoring, setExternalMonitoring] = useState<ExternalMonitoringStatusDTO | null>(null);
  const [hookBusy, setHookBusy] = useState<LaunchAgent | null>(null);
  const [copiedSnippet, setCopiedSnippet] = useState(false);
  const [showCodexSnippet, setShowCodexSnippet] = useState(false);
  const [windowInput, setWindowInput] = useState(() =>
    storeSettings ? String(storeSettings.activeTabWindowMinutes) : '',
  );
  const [summaryModelInput, setSummaryModelInput] = useState(() => storeSettings?.summaryModel ?? '');
  const [geminiKeyInput, setGeminiKeyInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    dialogRef.current?.showModal();
    void api.agents().then(setAgentStatuses).catch(() => {});
    void api.externalMonitoring().then(setExternalMonitoring).catch(() => {});
    api.settings().then(
      (next) => {
        setSettings(next);
        setWindowInput(String(next.activeTabWindowMinutes));
        setSummaryModelInput(next.summaryModel);
        useStore.getState().setSettings(next);
      },
      (err: unknown) => setError(err instanceof Error ? err.message : 'Could not read settings.'),
    );
  }, []);

  useEffect(() => {
    selectedTabRef.current?.focus();
  }, [tab]);

  const update = async (change: SettingsUpdateRequest) => {
    if (!settings) return;
    const previous = settings;
    const { geminiApiKey: _key, chatDefaults: chatDefaultsPatch, ...visible } = change;
    const mergedChatDefaults = chatDefaultsPatch && settings.chatDefaults
      ? {
          'claude-code': { ...settings.chatDefaults['claude-code'], ...chatDefaultsPatch['claude-code'] },
          codex: { ...settings.chatDefaults.codex, ...chatDefaultsPatch.codex },
          antigravity: { ...settings.chatDefaults.antigravity, ...chatDefaultsPatch.antigravity },
        }
      : settings.chatDefaults;
    setSettings({ ...settings, ...visible, chatDefaults: mergedChatDefaults });
    setSaving(true);
    setError(null);
    try {
      const next = await api.updateSettings(change);
      setSettings(next);
      useStore.getState().setSettings(next);
      if (change.activeTabWindowMinutes !== undefined) setWindowInput(String(next.activeTabWindowMinutes));
      if (change.summaryModel !== undefined) setSummaryModelInput(next.summaryModel);
      if (change.geminiApiKey !== undefined) setGeminiKeyInput('');
    } catch (err) {
      setSettings(previous);
      if (change.activeTabWindowMinutes !== undefined) setWindowInput(String(previous.activeTabWindowMinutes));
      if (change.summaryModel !== undefined) setSummaryModelInput(previous.summaryModel);
      setError(err instanceof Error ? err.message : 'Could not save setting.');
    } finally {
      setSaving(false);
    }
  };

  const parsedWindow = parseWindowMinutes(windowInput);
  const windowDirty = settings !== null && parsedWindow !== settings.activeTabWindowMinutes;
  const summaryModelDirty = settings !== null && summaryModelInput.trim() !== settings.summaryModel;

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

  const commitSummaryModel = async () => {
    if (!settings || saving) return;
    const trimmed = summaryModelInput.trim();
    if (trimmed === settings.summaryModel) {
      setSummaryModelInput(trimmed);
      return;
    }
    await update({ summaryModel: trimmed });
  };

  const runHookAction = async (agent: LaunchAgent, action: 'install' | 'uninstall') => {
    setHookBusy(agent);
    setError(null);
    try {
      const next = await api.externalHookAction({ agent, action });
      setExternalMonitoring(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update external hooks.');
    } finally {
      setHookBusy(null);
    }
  };

  const copySnippet = async (text: string) => {
    try {
      if (window.agentvanDesktop?.copy) await window.agentvanDesktop.copy(text);
      else await navigator.clipboard.writeText(text);
      setCopiedSnippet(true);
      setTimeout(() => setCopiedSnippet(false), 2000);
    } catch {
      setError('Could not copy snippet to clipboard.');
    }
  };

  const summaryProviderOptions = SUMMARY_PROVIDER_LABELS.map((item) => {
    if (item.value === 'auto' || !agentStatuses) return item;
    const installed = agentStatuses.find((a) => a.kind === item.value)?.installed;
    return installed === false ? { value: item.value, label: `${item.label} (not installed)` } : item;
  });
  const selectedProviderMissing =
    settings !== null &&
    settings.summaryProvider !== 'auto' &&
    agentStatuses?.find((a) => a.kind === settings.summaryProvider)?.installed === false;
  const anySummarizerInstalled = agentStatuses ? agentStatuses.some((a) => a.installed) : true;

  // Keep forms, phone pairing and account authorization alive across tab changes.
  const panel = (id: SettingsTab) => ({
    id: `settings-panel-${id}`,
    role: 'tabpanel',
    'aria-labelledby': `settings-tab-${id}`,
    hidden: activeTab !== id,
    className: 'min-h-0 flex-1 space-y-5 overflow-y-auto p-4 sm:p-6',
  });

  return (
    <dialog
      ref={dialogRef}
      onClose={close}
      onClick={(e) => {
        if (e.target === dialogRef.current) close(); // click on the backdrop
      }}
      aria-labelledby="settings-title"
      className="m-auto h-[min(580px,calc(100dvh-32px))] w-[min(800px,calc(100vw-32px))] overflow-hidden rounded-xl border border-border bg-panel p-0 text-text shadow-2xl backdrop:bg-black/50"
    >
      <div className="flex h-full flex-col">
        <header className="flex shrink-0 items-center justify-between px-4 py-3 sm:px-6">
          <h2 id="settings-title" className="text-base font-semibold">Settings</h2>
          <button
            type="button"
            aria-label="Close"
            onClick={close}
            className="-mr-2 flex size-8 items-center justify-center rounded-md text-faint hover:bg-raised hover:text-text"
          >
            <Icon name="close" size={16} />
          </button>
        </header>
        <div
          role="tablist"
          aria-label="Settings"
          className="tab-strip flex shrink-0 gap-1 overflow-x-auto border-y border-border bg-bg/60 px-4 py-2 sm:px-6"
        >
          {tabs.map(({ id, label }, index) => (
            <button
              key={id}
              id={`settings-tab-${id}`}
              type="button"
              role="tab"
              aria-selected={activeTab === id}
              aria-controls={`settings-panel-${id}`}
              tabIndex={activeTab === id ? 0 : -1}
              ref={activeTab === id ? selectedTabRef : null}
              onClick={() => setTab(id)}
              onKeyDown={(e) => {
                let next: number;
                switch (e.key) {
                  case 'ArrowRight': next = (index + 1) % tabs.length; break;
                  case 'ArrowLeft': next = (index + tabs.length - 1) % tabs.length; break;
                  case 'Home': next = 0; break;
                  case 'End': next = tabs.length - 1; break;
                  default: return;
                }
                e.preventDefault();
                setTab(tabs[next]!.id);
              }}
              className="flex shrink-0 items-center gap-1.5 rounded-md px-3 py-1.5 text-[13px] font-medium text-muted hover:bg-raised hover:text-text aria-selected:bg-panel aria-selected:text-text aria-selected:shadow-xs aria-selected:ring-1 aria-selected:ring-border"
            >
              <span>{label}</span>
              {id === 'updates' && showUpdateDot && (
                <span aria-hidden className="size-1.5 rounded-full bg-accent" />
              )}
            </button>
          ))}
        </div>

        <div {...panel('general')}>
          {launchLock && (
            <section aria-label="Agent launches" className="rounded-lg border border-border bg-bg/60 px-3 py-2.5">
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-[13px] font-semibold">{launchLock.locked ? 'Agent launches locked' : 'Agent launches'}</h3>
                <button type="button" disabled={!connected || lockBusy || launchLock.report?.stopping} onClick={() => void toggleLaunchLock()}
                  className="shrink-0 rounded-md border border-border bg-raised px-3 py-1.5 text-xs font-medium text-text hover:bg-hover disabled:opacity-50">
                  {launchLock.locked ? 'Unlock launches' : 'Lock launches'}
                </button>
              </div>
              <p className="mt-1.5 text-[11.5px] leading-snug text-muted">
                {launchLock.locked
                  ? 'New work and agent terminal input are blocked on this computer. Unlocking leaves queued messages unsent.'
                  : 'Block new agent work and agent terminal input on this computer, including requests from paired devices. Locking clears pending approvals and cancels background reviews. Running agents may continue.'}
              </p>
              {!launchLock.persisted && <p role="alert" className="text-xs text-error">Lock could not be saved. Check it again after restarting.</p>}
              {lockError && <p role="alert" className="text-xs text-error">{lockError}</p>}
            </section>
          )}
          <fieldset className="min-w-0">
            <legend className="mb-3 text-[13px] font-semibold">Notifications</legend>
            <div className="flex flex-col gap-1.5">
              {(
                [
                  ['notifyAttention', 'When a session asks for permission, asks a question or fails'],
                  ['notifyDone', 'When a session finishes its task'],
                  ['notifyExternal', 'For external sessions started outside AgentVan'],
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="flex items-center gap-2 text-[13px]">
                  <input
                    type="checkbox"
                    checked={settings?.[key] ?? false}
                    disabled={!settings || saving || (key === 'notifyExternal' && !settings.monitorExternalSessions)}
                    onChange={(e) => void update({ [key]: e.target.checked })}
                    className="size-3.5 shrink-0 accent-accent disabled:opacity-60"
                  />
                  <span className={key === 'notifyExternal' && settings && !settings.monitorExternalSessions ? 'text-faint' : ''}>
                    {label}
                  </span>
                </label>
              ))}
            </div>
            <p className="mt-1.5 text-[11.5px] leading-snug text-faint">
              Not shown for the session you are looking at. When no panel is open, or the browser has not been allowed to
              notify, desktop notifications come from the daemon instead.
            </p>
          </fieldset>

          <fieldset className="min-w-0">
            <legend className="mb-3 text-[13px] font-semibold">Active tabs</legend>
            <label htmlFor="settings-active-tab-window" className={labelClass}>
              Include recently active tabs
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
                className={`${field} min-w-0 max-w-24 tabular-nums disabled:opacity-60`}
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
              The "Active tabs" filter shows currently working sessions as well as finished sessions active within this
              window. Set to 0 to show only currently working sessions.
            </p>
          </fieldset>

          {sleep?.supported && (
            <fieldset className="min-w-0">
              <legend className="mb-3 text-[13px] font-semibold">System sleep (macOS)</legend>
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
                Runs <code className="font-mono">sudo pmset -a disablesleep</code> (prompts for admin password). Prevents
                sleep even when a laptop lid is closed—remember to turn this off before putting your Mac in a bag.
              </p>
              {sleepError && (
                <p role="alert" className="mt-1.5 text-xs text-error">
                  {sleepError}
                </p>
              )}
            </fieldset>
          )}
        </div>

        <div {...panel('agents')}>
          <fieldset className="min-w-0">
            <legend className="mb-3 text-[13px] font-semibold">New session defaults</legend>
            <div className="grid gap-3 sm:grid-cols-3">
              <SettingSelect
                id="settings-launch-surface"
                label="Open new sessions in"
                value={settings?.launchSurface}
                disabled={!settings?.launchSurface || saving}
                options={[{ value: 'chat', label: 'Chat' }, { value: 'terminal', label: 'Terminal' }]}
                onChange={(value) => void update({ launchSurface: value as SettingsDTO['launchSurface'] })}
              />
              <SettingSelect
                id="settings-launch-agent"
                label="Agent"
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
              Chat uses the selected agent and Claude Code model when available; agents without Chat enabled open in Terminal.
              Permission mode, effort, load profile and Codex display apply to Terminal only.
            </p>
          </fieldset>

          <fieldset className="min-w-0">
            <legend className="mb-1.5 text-[13px] font-semibold">Default chat permissions</legend>
            <p className="mb-3 text-[11.5px] leading-snug text-faint">
              Default tool profile and permission mode for new desktop and web chats. Individual projects can override these in Project permissions.
            </p>
            <div className="space-y-2.5">
              {CONFIGURABLE_CHAT_AGENTS.map((agent) => {
                const agentLabel = AGENTS.find((a) => a.value === agent)?.label ?? agent;
                const installed = agentStatuses?.find((a) => a.kind === agent)?.installed;
                const current = settings?.chatDefaults?.[agent];
                const isReadOnly = current?.mode === 'deny-edits';
                const toolOptions = toolProfileOptions(agent);
                const modeOptions = projectModeOptions(agent).map((m) => ({ value: m, label: modes[m] }));
                return (
                  <div key={agent} className="rounded-lg border border-border bg-bg/60 px-3 py-2.5">
                    <div className="mb-2 flex items-center gap-2">
                      <span className="text-[13px] font-medium text-text">{agentLabel}</span>
                      {installed === false && (
                        <span className="rounded bg-raised px-1.5 py-0.5 text-[10.5px] text-faint">Not detected</span>
                      )}
                    </div>
                    <div className="grid gap-2.5 sm:grid-cols-2">
                      <SettingSelect
                        id={`settings-chat-tools-${agent}`}
                        label="Tool profile"
                        value={isReadOnly ? 'files' : current?.toolProfile}
                        disabled={!settings || saving || isReadOnly}
                        options={toolOptions}
                        onChange={(value) =>
                          void update({ chatDefaults: { [agent]: { toolProfile: value as ChatToolProfile } } })
                        }
                      />
                      <SettingSelect
                        id={`settings-chat-mode-${agent}`}
                        label="Permission mode"
                        value={current?.mode}
                        disabled={!settings || saving}
                        options={modeOptions}
                        onChange={(value) =>
                          void update({ chatDefaults: { [agent]: { mode: value as ProjectMode } } })
                        }
                      />
                    </div>
                    {isReadOnly && (
                      <p className="mt-1.5 text-[11px] leading-snug text-faint">
                        Read only limits tools to local inspection.
                      </p>
                    )}
                    {!isReadOnly && (current?.mode === 'auto' || current?.mode === 'accept-edits') && (
                      <p className="mt-1.5 text-[11px] leading-snug text-attention">
                        {current.mode === 'auto'
                          ? `${agentLabel} may approve commands and access without asking.`
                          : 'Project edits will be approved automatically.'}
                      </p>
                    )}
                    {agent === 'antigravity' && current?.mode === 'auto' && current.toolProfile !== 'full' && (
                      <p className="mt-1 text-[11px] leading-snug text-attention">
                        Auto requires Full tools in Antigravity; otherwise requests are reviewed under the selected tool profile.
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
            <p className="mt-2 text-[11.5px] leading-snug text-faint">
              Existing chats keep their current mode and tools. Phone launches always use safe permissions, and Full access always requires confirmation.
            </p>
          </fieldset>

          <fieldset className="min-w-0">
            <legend className="mb-3 text-[13px] font-semibold">Claude Code defaults</legend>
            <div className="grid gap-3 sm:grid-cols-3">
              <SettingSelect
                id="settings-launch-model"
                label="Model"
                value={settings?.launchModel}
                disabled={!settings || saving}
                options={[...MODEL_CHOICES, { value: '', label: 'CLI default' }]}
                onChange={(value) => void update({ launchModel: value })}
              />
              <SettingSelect
                id="settings-launch-effort"
                label="Effort"
                value={settings?.launchEffort}
                disabled={!settings || saving}
                options={[...EFFORT_CHOICES, { value: '', label: 'CLI default' }]}
                onChange={(value) => void update({ launchEffort: value })}
              />
              <SettingSelect
                id="settings-launch-profile"
                label="Load profile"
                value={settings?.launchProfile}
                disabled={!settings || saving}
                options={PROFILES.map((p) => ({ value: p.value, label: `${p.label} (~${p.tokens} tokens)` }))}
                onChange={(value) => void update({ launchProfile: value as SettingsDTO['launchProfile'] })}
              />
            </div>
            <p className="mt-1.5 text-[11.5px] leading-snug text-faint">
              {PROFILES.find((p) => p.value === settings?.launchProfile)?.hint}
            </p>
          </fieldset>

          <div className="grid gap-5 sm:grid-cols-2">
            <fieldset className="min-w-0">
              <legend className="mb-3 text-[13px] font-semibold">OpenAI Codex</legend>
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
            </fieldset>
            <fieldset className="min-w-0">
              <legend className="mb-3 text-[13px] font-semibold">Google Gemini CLI</legend>
              <p className="text-xs text-muted">{geminiKeyStatus(settings)}</p>
              <button type="button" className="mt-2 text-xs font-medium text-accent hover:underline"
                onClick={() => setTab('integrations')}>
                Manage API key in Integrations
              </button>
            </fieldset>
          </div>

          <fieldset className="min-w-0 border-t border-border pt-5">
            <legend className="mb-2 text-[13px] font-semibold">External session monitoring</legend>
            <label className="flex items-start gap-2 text-[13px]">
              <input
                type="checkbox"
                checked={settings?.monitorExternalSessions ?? true}
                disabled={!settings || saving}
                onChange={(e) => void update({ monitorExternalSessions: e.target.checked })}
                className="mt-0.5 size-3.5 shrink-0 accent-accent disabled:opacity-60"
              />
              <span>
                <span className="block font-medium text-text">Monitor sessions started outside AgentVan</span>
                <span className="mt-0.5 block text-[11.5px] leading-snug text-faint">
                  Tracks live working, waiting and exit status automatically from transcripts and running CLI processes.
                  Install optional hooks below for instant permission prompts and exit signals; AgentVan backs up user
                  config files before editing and never blocks external CLIs.
                </span>
              </span>
            </label>

            {externalMonitoring && (
              <div className="mt-3 space-y-2">
                {externalMonitoring.agents.map((item) => {
                  const agentLabel = AGENTS.find((a) => a.value === item.agent)?.label ?? item.agent;
                  const busy = hookBusy === item.agent;
                  return (
                    <div
                      key={item.agent}
                      className="rounded-lg border border-border bg-bg/60 px-3 py-2.5"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[13px] font-medium text-text">{agentLabel}</span>
                        {!item.cliInstalled && (
                          <span className="rounded bg-raised px-1.5 py-0.5 text-[10.5px] text-faint">Not detected</span>
                        )}
                        <span
                          className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                            item.installed
                              ? 'bg-done-soft text-done'
                              : 'bg-raised text-muted'
                          }`}
                        >
                          {item.installed ? 'Hooks installed' : 'Transcript monitoring'}
                        </span>
                        <div className="ml-auto flex items-center gap-1.5">
                          {item.mode === 'managed' ? (
                            item.installed ? (
                              <button
                                type="button"
                                disabled={busy || !settings?.monitorExternalSessions}
                                onClick={() => void runHookAction(item.agent, 'uninstall')}
                                className="rounded-md border border-border px-2.5 py-1 text-xs text-muted hover:bg-raised hover:text-error disabled:opacity-50"
                              >
                                {busy ? 'Removing…' : 'Uninstall hooks'}
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={busy || !settings?.monitorExternalSessions || Boolean(item.warning)}
                                onClick={() => void runHookAction(item.agent, 'install')}
                                className="rounded-md border border-border bg-raised px-2.5 py-1 text-xs font-medium text-text hover:bg-hover disabled:opacity-50"
                              >
                                {busy ? 'Installing…' : 'Install hooks'}
                              </button>
                            )
                          ) : (
                            item.snippet && (
                              <button
                                type="button"
                                onClick={() => setShowCodexSnippet((open) => !open)}
                                className="rounded-md border border-border bg-raised px-2.5 py-1 text-xs font-medium text-text hover:bg-hover"
                              >
                                {showCodexSnippet ? 'Hide config snippet' : 'Optional hook snippet'}
                              </button>
                            )
                          )}
                        </div>
                      </div>
                      <p className="mt-1 text-[11.5px] leading-snug text-muted">{item.note}</p>
                      <p className="mt-0.5 truncate font-mono text-[10.5px] text-faint" title={item.configPath}>
                        {item.configPath}
                        {item.backupPath ? ' · backup saved' : ''}
                      </p>
                      {item.warning && (
                        <p role="alert" className="mt-1 text-[11.5px] text-attention">
                          {item.warning}
                        </p>
                      )}
                      {item.mode === 'snippet' && item.snippet && showCodexSnippet && (
                        <div className="mt-2 rounded-md border border-border bg-panel p-2">
                          <div className="mb-1.5 flex items-center justify-between gap-2">
                            <span className="text-[11px] text-muted">Paste into ~/.codex/config.toml</span>
                            <button
                              type="button"
                              onClick={() => void copySnippet(item.snippet!)}
                              className="rounded border border-border bg-raised px-2 py-0.5 text-[11px] font-medium text-text hover:bg-hover"
                            >
                              {copiedSnippet ? 'Copied' : 'Copy snippet'}
                            </button>
                          </div>
                          <pre className="overflow-x-auto font-mono text-[10.5px] leading-relaxed text-muted">
                            {item.snippet}
                          </pre>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </fieldset>
        </div>

        <div {...panel('summaries')}>
          <fieldset className="min-w-0">
            <legend className="mb-3 text-[13px] font-semibold">Session summaries</legend>
            <div className="mt-2.5 grid gap-3 sm:grid-cols-2">
              <SettingSelect
                id="settings-summary-provider"
                label="Summarizer CLI"
                value={settings?.summaryProvider}
                disabled={!settings || saving}
                options={summaryProviderOptions}
                onChange={(value) => void update({ summaryProvider: value as SummaryProvider })}
              />
              {settings?.summaryProvider === 'claude-code' ? (
                <SettingSelect
                  id="settings-summary-model"
                  label="Summarizer model"
                  value={settings.summaryModel}
                  disabled={saving}
                  options={[{ value: '', label: 'Default (Haiku)' }, ...MODEL_CHOICES]}
                  onChange={(value) => void update({ summaryModel: value })}
                />
              ) : (
                <div>
                  <label htmlFor="settings-summary-model" className={labelClass}>
                    Summarizer model
                  </label>
                  <div className="flex gap-1.5">
                    <input
                      id="settings-summary-model"
                      type="text"
                      value={summaryModelInput}
                      disabled={!settings || saving}
                      onChange={(e) => setSummaryModelInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void commitSummaryModel();
                        }
                      }}
                      onBlur={() => void commitSummaryModel()}
                      placeholder="Provider default"
                      className={`${field} min-w-0 flex-1 font-mono text-xs disabled:opacity-60`}
                    />
                    {summaryModelDirty && (
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => void commitSummaryModel()}
                        className="shrink-0 rounded-md border border-border bg-raised px-2 py-1 text-xs font-medium text-text hover:bg-hover disabled:opacity-50"
                      >
                        Save
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>

            {(selectedProviderMissing || !anySummarizerInstalled) && (
              <p role="alert" className="mt-2 text-[11.5px] leading-snug text-attention">
                {selectedProviderMissing
                  ? 'The selected summarizer CLI is not detected on PATH. Switch to Auto or an installed CLI.'
                  : 'No supported coding agent CLI (claude, codex, gemini, or agy) was detected on PATH.'}
              </p>
            )}
            <p className="mt-1.5 text-[11.5px] leading-snug text-faint">
              Summaries run only when you request them.
            </p>
          </fieldset>

          <fieldset className="min-w-0">
            <legend className="mb-3 text-[13px] font-semibold">"New session from summary"</legend>
            <div className="grid gap-3 sm:grid-cols-2">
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
              Used when Claude Code is selected (or first available under Auto) to write the handoff summary. When another
              summarizer CLI is active, its configured summarizer model is used instead.
            </p>
          </fieldset>

          <fieldset className="min-w-0">
            <legend className="mb-3 text-[13px] font-semibold">Memory approval</legend>
            <div className="space-y-2.5">
              {MEMORY_APPROVAL_OPTIONS.map((option) => {
                const activeMode: MemoryApprovalMode =
                  settings?.memoryApprovalMode ?? (settings?.memoryRequireApproval === false ? 'auto' : 'always');
                return (
                  <label key={option.value} className="flex items-start gap-2.5 text-[13px]">
                    <input
                      type="radio"
                      name="memory-approval-mode"
                      value={option.value}
                      checked={activeMode === option.value}
                      disabled={!settings || saving}
                      onChange={() => void update({ memoryApprovalMode: option.value })}
                      className="mt-0.5 size-3.5 shrink-0 accent-accent disabled:opacity-60"
                    />
                    <span className="min-w-0">
                      <span className="block font-medium text-text">{option.label}</span>
                      <span className="mt-0.5 block text-[11.5px] leading-snug text-faint">{option.description}</span>
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        </div>

        <div {...panel('permissions')}>
          {activeTab === 'permissions' && <PermissionsSettings />}
        </div>
        <div {...panel('integrations')}>
          <fieldset className="min-w-0">
            <legend className="mb-3 text-[13px] font-semibold">Google Gemini API</legend>
            <label htmlFor="settings-gemini-api-key" className={labelClass}>
              API key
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
              Passed as <code className="font-mono">GEMINI_API_KEY</code> when launching Google Gemini CLI sessions. Saved
              locally in AgentVan and never exposed back in plain text.
            </p>
          </fieldset>

          <IntegrationAccounts />
        </div>

        <div {...panel('mobile')}>
          <MobilePanel />
        </div>

        {desktopUpdatesAvailable && (
          <div {...panel('updates')}>
            <UpdatesPanel />
          </div>
        )}

        {error && (
          <p role="alert" className="shrink-0 border-t border-border px-4 py-3 text-xs text-error sm:px-6">
            {error}
          </p>
        )}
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
