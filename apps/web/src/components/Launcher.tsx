import {
  contextWeight,
  type AgentModelChoice,
  type AgentStatusDTO,
  type CodexDisplayMode,
  DEFAULT_CODEX_DISPLAY_MODE,
  DEFAULT_LAUNCH_AGENT,
  DEFAULT_LAUNCH_EFFORT,
  DEFAULT_LAUNCH_MODEL,
  DEFAULT_LAUNCH_PERMISSION_MODE,
  DEFAULT_LAUNCH_PROFILE,
  EFFORT_CHOICES,
  GEMINI_MODEL_CHOICES,
  type HandoffMode,
  type HandoffPackage,
  type LaunchAgent,
  type LaunchOptionsDTO,
  type LaunchProfile,
  type LoadSelection,
  matchProfile,
  type PermissionMode,
  profileSelection,
  type SettingsDTO,
  validateHandoffDraft,
} from '@agentvan/shared';
import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { api } from '../api.ts';
import {
  acceptPendingDraft,
  applyGeneratedDraft,
  createHandoffDraftState,
  dismissPendingDraft,
  editDraftText,
  isDraftEdited,
  resetDraftToGenerated,
  type HandoffDraftState,
} from '../handoffDraft.ts';
import { HandoffDraftEditor } from './HandoffDraftEditor.tsx';
import {
  cachedAgentModels,
  chatEffort,
  CLAUDE_FALLBACK_MODELS,
  defaultModelChoice,
  fetchAgentModels,
  findModelChoice,
  splitModelChoices,
} from '../chatModels.ts';
import { IS_MAC } from '../format.ts';
import { type LauncherPreset, useStore } from '../store.ts';
import { AgentLogo } from './AgentLogo.tsx';
import { ProjectDirectory } from './ProjectDirectory.tsx';
import { PromptTemplates } from './PromptTemplates.tsx';
import { ContextNotice } from './ContextNotice.tsx';
import { Dropdown, MenuHeading, MenuOption, MenuSeparator } from './Dropdown.tsx';
import { Icon } from './Icon.tsx';
import { LoadPicker } from './LoadPicker.tsx';
import { HandoffChecklist } from './SmartHandoff.tsx';
import { TabGroupDot } from './TabGroups.tsx';

// The launcher keeps the project and prompt prominent, with session settings in a toolbar.

type Agent = LaunchAgent;
type ModeOption = { value: PermissionMode | ''; label: string; hint: string };

export const AGENTS: Array<{ value: Agent; label: string }> = [
  { value: 'claude-code', label: 'Claude Code' },
  { value: 'codex', label: 'OpenAI Codex' },
  { value: 'gemini', label: 'Google Gemini' },
  { value: 'antigravity', label: 'Antigravity' },
];

export const MODES: Record<Agent, ModeOption[]> = {
  'claude-code': [
    { value: 'auto', label: 'Auto', hint: 'Approves routine actions on its own.' },
    { value: 'acceptEdits', label: 'Accept edits', hint: 'Edits files freely, asks before commands.' },
    { value: 'manual', label: 'Ask every step', hint: 'Asks before each action.' },
    { value: 'plan', label: 'Plan', hint: 'Reads and plans without making changes.' },
    { value: '', label: 'CLI default', hint: 'Uses your Claude Code settings.' },
  ],
  codex: [
    { value: 'auto', label: 'Auto (sandboxed)', hint: 'Runs in the workspace sandbox without approval prompts. Restricted actions stay blocked.' },
    { value: 'acceptEdits', label: 'Workspace write', hint: 'Writes in the workspace, asks when it needs more.' },
    { value: 'manual', label: 'Ask for untrusted', hint: 'Asks before running untrusted commands.' },
    { value: 'plan', label: 'Read only', hint: 'Read-only sandbox.' },
    { value: '', label: 'CLI default', hint: 'Uses your Codex configuration.' },
  ],
  gemini: [
    { value: 'auto', label: 'Auto (YOLO)', hint: 'Approves every tool call (--approval-mode yolo).' },
    { value: 'acceptEdits', label: 'Auto-approve edits', hint: 'Approves file edits, asks for the rest.' },
    { value: 'manual', label: 'Ask every step', hint: 'Asks before each tool call.' },
    { value: 'plan', label: 'Plan (read only)', hint: 'Plans without making changes.' },
    { value: '', label: 'CLI default', hint: 'Uses your Gemini CLI settings.' },
  ],
  antigravity: [
    { value: 'auto', label: 'Auto (sandboxed)', hint: 'Approves workspace edits and runs commands in the terminal sandbox (--mode auto).' },
    { value: 'acceptEdits', label: 'Accept edits', hint: 'Approves file edits, asks before commands.' },
    { value: 'manual', label: 'Ask before actions', hint: 'Requests a review for each tool call.' },
    { value: 'plan', label: 'Plan', hint: 'Plans without making changes.' },
    { value: '', label: 'CLI default', hint: 'Uses your Antigravity settings.' },
  ],
};

// Measurements and scope: docs/06-lean-profile.md
export const PROFILES: Array<{ value: Exclude<LaunchProfile, 'custom'>; label: string; hint: string; tokens: string }> = [
  { value: 'full', label: 'Full', hint: 'All your MCP servers and tools.', tokens: '52.9k' },
  {
    value: 'lean',
    label: 'Lean',
    hint: 'No MCP servers or large helpers (Artifact, Workflow, scheduling). Subagents, skills and web search work; connectors and /loop are off.',
    tokens: '25.6k',
  },
  {
    value: 'core',
    label: 'Core',
    hint: 'Only file, shell, web search and plan mode tools. No subagents, skills or browser.',
    tokens: '16.4k',
  },
];

export const DISPLAY_MODES: Array<{ value: CodexDisplayMode; label: string; hint: string }> = [
  { value: 'fullscreen', label: 'Full screen', hint: 'Fits the interactive interface to the terminal pane.' },
  { value: 'inline', label: 'Inline', hint: 'Keeps the classic terminal layout and scrollback.' },
];

const LAST_CWD = 'agentvan.lastCwd';

/** The choices the launcher opens with, set in Settings → "New session defaults". */
type LaunchDefaults = Pick<
  SettingsDTO,
  'launchAgent' | 'launchModel' | 'launchEffort' | 'launchPermissionMode' | 'launchProfile' | 'launchCodexDisplayMode'
>;
const BUILTIN_DEFAULTS: LaunchDefaults = {
  launchAgent: DEFAULT_LAUNCH_AGENT,
  launchModel: DEFAULT_LAUNCH_MODEL,
  launchEffort: DEFAULT_LAUNCH_EFFORT,
  launchPermissionMode: DEFAULT_LAUNCH_PERMISSION_MODE,
  launchProfile: DEFAULT_LAUNCH_PROFILE,
  launchCodexDisplayMode: DEFAULT_CODEX_DISPLAY_MODE,
};

const chip =
  'flex h-7 max-w-[200px] items-center gap-1 rounded-md px-2 text-xs text-muted hover:bg-raised hover:text-text focus-visible:bg-raised focus-visible:outline-none aria-expanded:bg-raised aria-expanded:text-text';
const menuInput =
  'w-full rounded-md border border-border bg-bg px-2 py-1 font-mono text-xs text-text placeholder:font-sans placeholder:text-faint focus:border-accent focus:outline-none';

function pickAntigravityEffort(efforts: string[], current: string): string {
  if (!efforts.length) return '';
  if (current && efforts.includes(current)) return current;
  if (efforts.includes('high')) return 'high';
  if (efforts.includes('medium')) return 'medium';
  return efforts[0] ?? '';
}

const effortLabel = (value: string) => EFFORT_CHOICES.find((e) => e.value === value)?.label ?? value;

export function Launcher({ preset }: { preset: LauncherPreset }) {
  const close = useStore((s) => s.closeLauncher);
  const openOrchestrator = useStore((s) => s.openOrchestrator);
  const setSettingsTab = useStore((s) => s.setSettingsTab);
  const storeSettings = useStore((s) => s.settings);
  const tabGroups = useStore((s) => s.tabGroups);
  const { handoff } = preset;
  const shell = preset.kind === 'shell';
  const resuming = Boolean(preset.resumeSessionId);
  const [groupId, setGroupId] = useState(() => useStore.getState().selectedTabGroupId);
  const group = tabGroups.find((item) => item.id === groupId);
  const resumed = useStore((s) => (preset.resumeSessionId ? s.sessions[preset.resumeSessionId] : undefined));
  // For a heavy session with an expired cache, the button signals that resuming is a deliberate choice.
  const heavy = resumed ? contextWeight(resumed).level === 'warn' : false;

  const defaultsFor = (from: SettingsDTO | null): LaunchDefaults => from ?? BUILTIN_DEFAULTS;
  const [initialDefaults] = useState(() => defaultsFor(storeSettings));
  const initialAgent: Agent =
    handoff?.target ?? preset.agent ?? AGENTS.find((a) => a.value === resumed?.agentKind)?.value ?? (shell ? 'claude-code' : initialDefaults.launchAgent);
  const [agentStatuses, setAgentStatuses] = useState<AgentStatusDTO[] | null>(null);
  const [agent, setAgent] = useState<Agent>(initialAgent);
  const claude = !shell && agent === 'claude-code';
  const codex = agent === 'codex';
  const gemini = agent === 'gemini';
  const antigravity = agent === 'antigravity';
  const [claudeModels, setClaudeModels] = useState<AgentModelChoice[]>(() => {
    const cached = cachedAgentModels('claude-code');
    return cached.length ? cached : CLAUDE_FALLBACK_MODELS;
  });
  const [codexModels, setCodexModels] = useState<AgentModelChoice[]>(() => cachedAgentModels('codex'));
  const [geminiModels, setGeminiModels] = useState<AgentModelChoice[]>([...GEMINI_MODEL_CHOICES]);
  const [antigravityModels, setAntigravityModels] = useState<AgentModelChoice[]>(() => cachedAgentModels('antigravity'));
  const [showOlderModels, setShowOlderModels] = useState(false);
  const [settings, setSettings] = useState<SettingsDTO | null>(storeSettings);
  const [cwd, setCwd] = useState(() => preset.cwd ?? localStorage.getItem(LAST_CWD) ?? '');
  const [model, setModel] = useState(claude ? initialDefaults.launchModel : '');
  const [effort, setEffort] = useState(claude ? initialDefaults.launchEffort : '');
  const [mode, setMode] = useState<PermissionMode | ''>(initialDefaults.launchPermissionMode);
  const [codexDisplayMode, setCodexDisplayMode] = useState<CodexDisplayMode>(initialDefaults.launchCodexDisplayMode);
  // Selected profile; once a checkbox changes, `selection` is filled and the profile is derived from it.
  const [basePreset, setBasePreset] = useState<Exclude<LaunchProfile, 'custom'>>(initialDefaults.launchProfile);
  // Until the user changes something, fresher settings from the daemon may replace the opening choices.
  const touched = useRef(false);
  const [selection, setSelection] = useState<LoadSelection | null>(null);
  const [options, setOptions] = useState<LaunchOptionsDTO | null>(null);
  const [optionsLoading, setOptionsLoading] = useState(false);
  const [showLoad, setShowLoad] = useState(false);
  const [prompt, setPrompt] = useState(preset.prompt ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [initialCwd] = useState(cwd);
  const [draft, setDraft] = useState<'loading' | 'ready' | 'empty' | 'failed'>(handoff ? 'loading' : 'ready');
  const [handoffState, setHandoffState] = useState<HandoffDraftState>(() =>
    createHandoffDraftState('terminal', 'smart', preset.prompt ?? ''),
  );
  const [summarizingHandoff, setSummarizingHandoff] = useState(false);
  const handoffReqSeq = useRef(0);

  const loadSessionHandoff = (nextMode: HandoffMode, force = false) => {
    if (!handoff) return;
    const seq = ++handoffReqSeq.current;
    setError(null);
    if (force) setDraft('loading');
    api.handoff(handoff.id, { destination: 'terminal', mode: nextMode }).then(result => {
      if (handoffReqSeq.current !== seq) return;
      if (result.cwd !== initialCwd) throw new Error('Project directory changed. Reopen Switch Agent to refresh.');
      setHandoffState(prev => {
        const next = applyGeneratedDraft(
          prev,
          {
            prompt: result.prompt,
            pkg: result.package ?? null,
            revision: result.revision,
            canSummarize: Boolean(result.canSummarize),
            mode: nextMode,
            destination: 'terminal',
          },
          { force },
        );
        setPrompt(next.text);
        return next;
      });
      setDraft(result.prompt ? 'ready' : 'empty');
    }).catch(err => {
      if (handoffReqSeq.current !== seq) return;
      setDraft('failed');
      setError(err instanceof Error ? err.message : 'Could not prepare the handoff.');
    });
  };

  useEffect(() => {
    if (!handoff) return;
    loadSessionHandoff('smart', true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handoff, initialCwd]);

  const summarizeHandoff = async () => {
    if (!handoff || summarizingHandoff || busy) return;
    const seq = ++handoffReqSeq.current;
    setSummarizingHandoff(true);
    setError(null);
    try {
      const result = await api.summarizeSessionHandoff(handoff.id, {
        targetAgent: agent,
        destination: 'terminal',
        mode: handoffState.mode,
        revision: handoffState.revision,
      });
      if (handoffReqSeq.current !== seq) return;
      if (result.cwd !== initialCwd) throw new Error('Project directory changed. Reopen Switch Agent to refresh.');
      setHandoffState(prev => {
        const next = applyGeneratedDraft(prev, {
          prompt: result.prompt,
          pkg: result.package,
          revision: result.revision,
          canSummarize: result.canSummarize,
          mode: prev.mode,
          destination: 'terminal',
        });
        setPrompt(next.text);
        return next;
      });
      setDraft(result.prompt ? 'ready' : 'empty');
    } catch (err) {
      if (handoffReqSeq.current === seq) {
        setError(err instanceof Error ? err.message : 'Could not generate AI handoff summary.');
      }
    } finally {
      if (handoffReqSeq.current === seq) setSummarizingHandoff(false);
    }
  };

  const handoffPkg: HandoffPackage | null = handoffState.pkg;
  const isReviewPrompt = Boolean(handoff || preset.prompt);
  const terminalValidation = prompt.trim() ? validateHandoffDraft(prompt, 'terminal') : { valid: true, chars: 0, maxChars: 20_000 };

  useEffect(() => {
    if (!claude) return;
    void fetchAgentModels('claude-code').then((list) => {
      if (list.length) setClaudeModels(list);
    });
  }, [claude]);

  useEffect(() => {
    if (codex) void fetchAgentModels('codex').then(setCodexModels);
  }, [codex]);

  useEffect(() => {
    if (!gemini) return;
    void fetchAgentModels('gemini').then((list) => {
      if (list.length) setGeminiModels(list);
    });
  }, [gemini]);

  useEffect(() => {
    if (!antigravity) return;
    void fetchAgentModels('antigravity').then(setAntigravityModels);
  }, [antigravity]);

  useEffect(() => {
    dialogRef.current?.showModal();
    // showModal() focuses the first control (the close button); move focus to the field the user starts with.
    dialogRef.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    if (shell) return;
    void api
      .agents()
      .then((list) => {
        setAgentStatuses(list);
        if (touched.current || resuming || handoff || preset.agent) return;
        const currentInstalled = list.find((item) => item.kind === agent)?.installed ?? true;
        if (!currentInstalled) {
          const fallback = list.find((item) => item.installed)?.kind;
          if (fallback) {
            setAgent(fallback);
            setModel(fallback === 'claude-code' ? defaultsFor(settings).launchModel : '');
            setEffort(fallback === 'claude-code' ? defaultsFor(settings).launchEffort : '');
          }
        }
      })
      .catch(() => {});
    void api
      .settings()
      .then((next) => {
        setSettings(next);
        if (touched.current) return;
        const agentNow = handoff?.target ?? preset.agent ?? AGENTS.find((a) => a.value === resumed?.agentKind)?.value ?? next.launchAgent;
        setAgent(agentNow);
        setModel(agentNow === 'claude-code' ? next.launchModel : '');
        setEffort(agentNow === 'claude-code' ? next.launchEffort : '');
        setMode(next.launchPermissionMode);
        setCodexDisplayMode(next.launchCodexDisplayMode);
        setBasePreset(next.launchProfile);
      })
      .catch(() => {});
  }, [shell]);

  // The server list depends on the directory; the first read takes a few seconds, so it starts once a directory is picked.
  useEffect(() => {
    if (!cwd || !claude) return;
    let cancelled = false;
    setOptions(null);
    setOptionsLoading(true);
    api
      .launchOptions(cwd)
      .then(
        (o) => {
          if (!cancelled) setOptions(o);
        },
        () => {
          if (!cancelled) setOptions({ cwd, servers: [], plugins: [], error: 'Could not load the server list.' });
        },
      )
      .finally(() => {
        if (!cancelled) setOptionsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [cwd, claude]);

  // Model and effort choices for the selected agent
  const modelChoices: ReadonlyArray<AgentModelChoice> = claude
    ? claudeModels
    : codex
      ? codexModels
      : gemini
        ? geminiModels
        : antigravityModels;
  const { primary: primaryModels, legacy: legacyModels } = splitModelChoices(modelChoices);
  const selectedModelChoice = findModelChoice(modelChoices, model);
  const defaultChoice = defaultModelChoice(modelChoices);
  const selectedAntigravityModel = antigravity ? antigravityModels.find((m) => m.value === model) : undefined;
  const codexModelEfforts = codexModels.find((m) => m.value === model)?.efforts;
  const effortChoices: string[] = claude
    ? selectedModelChoice
      ? selectedModelChoice.efforts
      : defaultChoice?.efforts.length
        ? defaultChoice.efforts
        : EFFORT_CHOICES.map((e) => e.value)
    : codex
      ? codexModelEfforts?.length
        ? codexModelEfforts
        : EFFORT_CHOICES.map((e) => e.value)
      : antigravity
        ? (selectedAntigravityModel?.efforts ?? [])
        : [];
  // Model IDs can be typed for Codex, and for the others when their model list could not be read.
  const freeModel = codex || !modelChoices.length;
  const agentLabel = AGENTS.find((a) => a.value === agent)?.label ?? agent;
  const modelText = model
    ? (selectedModelChoice?.label ?? model)
    : (defaultChoice ? `Default (${defaultChoice.label})` : 'Default model');
  const modelChip = effort && effortChoices.length ? `${modelText} · ${effortLabel(effort)}` : modelText;
  const modes = MODES[agent];
  const modeLabel = modes.find((m) => m.value === mode)?.label ?? 'CLI default';

  const current = selection ?? profileSelection(basePreset, options);
  const profile: LaunchProfile = selection ? matchProfile(selection, options) : basePreset;
  const profileLabel = profile === 'custom' ? 'Custom' : (PROFILES.find((p) => p.value === profile)?.label ?? profile);

  const pickAgent = (value: Agent) => {
    const defaults = defaultsFor(settings);
    setAgent(value);
    setModel(value === 'claude-code' ? defaults.launchModel : '');
    setEffort(value === 'claude-code' ? defaults.launchEffort : '');
    setMode(defaults.launchPermissionMode);
  };

  const pickModel = (value: string) => {
    setModel(value);
    if (claude) {
      const nextEfforts = effortChoicesFor('claude-code', value, claudeModels, codexModels, antigravityModels);
      setEffort((prev) => chatEffort(nextEfforts, prev));
    }
    if (codex) setEffort('');
    if (antigravity) {
      const choice = antigravityModels.find((m) => m.value === value);
      setEffort(pickAntigravityEffort(choice?.efforts ?? [], effort));
    }
  };

  const selectedAgentStatus = agentStatuses?.find((item) => item.kind === agent);
  const selectedAgentMissing = !shell && selectedAgentStatus?.installed === false;

  // Directories can be typed/pasted directly, picked from recent projects, or chosen via the native folder picker.
  const pickDirectory = async () => {
    if (picking) return;
    setPicking(true);
    setError(null);
    try {
      const desktopPick = window.agentvanDesktop?.pickDirectory;
      const picked = desktopPick
        ? await desktopPick(cwd || undefined)
        : (await api.pickDirectory(cwd || undefined)).path;
      if (picked) setCwd(picked);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open the folder picker.');
    } finally {
      setPicking(false);
    }
  };

  const canStart = !busy && !picking && !summarizingHandoff && Boolean(cwd.trim()) &&
    terminalValidation.valid &&
    (!handoff || (draft !== 'loading' && draft !== 'failed' && !selectedAgentMissing && Boolean(prompt.trim())));

  const submit = async (event?: FormEvent, text = prompt) => {
    event?.preventDefault();
    if (!canStart) return;
    setBusy(true);
    setError(null);
    try {
      const resolvedModel =
        antigravity && selectedAntigravityModel?.efforts.length
          ? `${model}-${pickAntigravityEffort(selectedAntigravityModel.efforts, effort)}`
          : model || undefined;
      const terminal = shell
        ? await useStore.getState().openShellTerminal(cwd)
        : await useStore.getState().openAgentTerminal({
            cwd,
            agentKind: agent,
            model: resolvedModel,
            effort: !gemini && !antigravity && effort ? effort : undefined,
            permissionMode: mode || undefined,
            codexDisplayMode: codex ? codexDisplayMode : undefined,
            profile: claude ? profile : 'full',
            load: claude && profile === 'custom' ? current : undefined,
            prompt: resuming ? undefined : text.trim() || undefined,
            resumeSessionId: preset.resumeSessionId,
          }, resuming ? null : group?.id ?? null);
      try {
        localStorage.setItem(LAST_CWD, terminal.cwd);
      } catch {
        // preference could not be stored
      }
      // The warning was seen in the launcher; don't show it again in the new terminal.
      if (resumed) useStore.getState().acknowledge(resumed);
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : shell ? 'Could not open terminal.' : 'Could not start the session.');
      setBusy(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void submit();
    }
  };

  const title = handoff ? 'Switch Agent' : shell ? 'New terminal' : resuming ? 'Resume session' : 'New session';
  const openingTerminal = shell && busy;
  const geminiKeyMissing = gemini && settings !== null && !settings.geminiApiKeyMasked;

  return (
    <dialog
      ref={dialogRef}
      onClose={close}
      onCancel={(e) => { if (openingTerminal) e.preventDefault(); }}
      onClick={(e) => {
        if (!openingTerminal && e.target === dialogRef.current) close(); // click on the backdrop
      }}
      aria-label={title}
      className="m-auto w-[min(600px,calc(100vw-32px))] rounded-xl border border-border bg-panel p-0 text-text shadow-2xl backdrop:bg-black/50"
    >
      <form onSubmit={(e) => void submit(e)} onKeyDown={onKeyDown} className="flex flex-col gap-5 p-6">
        <header className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-semibold">{title}</h2>
            {handoff && (
              <p className="mt-1 text-[13px] leading-relaxed text-muted">
                Review the text for private details before sharing it with <strong className="text-text">{agentLabel}</strong>.
                Switching starts a new session in the same folder. Stop any ongoing edits first.
              </p>
            )}
            {resuming && <p className="mt-0.5 truncate text-[13px] text-muted">{preset.resumeTitle}</p>}
            {!resuming && preset.note && <p className="mt-0.5 truncate text-[13px] text-muted">{preset.note}</p>}
          </div>
          <button
            type="button"
            onClick={close}
            disabled={openingTerminal}
            aria-label="Close"
            className="-mt-1 -mr-2 flex size-8 items-center justify-center rounded-md text-faint hover:bg-raised hover:text-text"
          >
            <Icon name="close" size={16} />
          </button>
        </header>

        {resumed && claude && <ContextNotice session={resumed} variant="resume" />}

        {/* ① Project */}
        <ProjectDirectory cwd={cwd} change={path => { setError(null); setCwd(path); }}
          autoFocus={shell || !initialCwd} readOnly={!!handoff} showRecent={!resuming && !handoff}
          browse={pickDirectory} picking={picking} />

        {!shell && !resuming && !handoff && <PromptTemplates draft={prompt} locked={busy || picking}
          ready={canStart && !selectedAgentMissing} insert={setPrompt} start={text => submit(undefined, text)} />}

        {handoff && handoffPkg && (
          <div className="space-y-2 rounded-lg border border-border bg-raised/60 p-3 text-xs">
            <HandoffChecklist pkg={handoffPkg} compact edited={isDraftEdited(handoffState)} />
          </div>
        )}

        {/* ② Prompt and ③ configuration toolbar */}
        {!shell && (
          <div className="rounded-lg border border-border bg-bg focus-within:border-accent/60">
            {!resuming && (isReviewPrompt ? (
              <div className="p-3">
                <HandoffDraftEditor
                  label="First prompt"
                  text={prompt}
                  generatedText={handoffState.generatedText}
                  destination="terminal"
                  mode={handoff ? handoffState.mode : undefined}
                  onModeChange={handoff ? (nextMode => {
                    setHandoffState(prev => ({ ...prev, mode: nextMode }));
                    loadSessionHandoff(nextMode, false);
                  }) : undefined}
                  onChange={nextText => {
                    setPrompt(nextText);
                    setHandoffState(prev => editDraftText(prev, nextText));
                  }}
                  pkg={handoffPkg}
                  pending={handoffState.pending}
                  onAcceptPending={() => {
                    setHandoffState(prev => {
                      const next = acceptPendingDraft(prev);
                      setPrompt(next.text);
                      return next;
                    });
                  }}
                  onDismissPending={() => setHandoffState(dismissPendingDraft)}
                  onResetToGenerated={() => {
                    setHandoffState(prev => {
                      const next = resetDraftToGenerated(prev);
                      setPrompt(next.text);
                      return next;
                    });
                  }}
                  onRefresh={handoff ? () => loadSessionHandoff(handoffState.mode, false) : undefined}
                  canSummarize={Boolean(handoff && handoffState.canSummarize)}
                  summarizing={summarizingHandoff}
                  onSummarize={() => void summarizeHandoff()}
                  readOnly={draft === 'loading' || draft === 'failed' || summarizingHandoff}
                  disabled={busy}
                  rows={12}
                  placeholder={handoff
                    ? draft === 'loading' ? 'Preparing local handoff…' : 'Describe the work to continue…'
                    : 'Review the handoff prompt before starting…'}
                  allowShortenToFit
                />
              </div>
            ) : (
              <textarea
                aria-label="First prompt"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                rows={5}
                data-autofocus={Boolean(initialCwd) || undefined}
                placeholder="What should the agent work on? Optional — leave empty to start and type in the session."
                className="block max-h-[50vh] w-full resize-none bg-transparent px-3.5 pt-3 pb-2 text-[14px] leading-relaxed text-text placeholder:text-faint focus:outline-none"
              />
            ))}
            <div
              role="toolbar"
              aria-label="Session settings"
              onPointerDownCapture={() => {
                touched.current = true;
              }}
              onKeyDownCapture={() => {
                touched.current = true;
              }}
              className={`flex flex-wrap items-center gap-0.5 px-1.5 py-1.5 ${resuming ? '' : 'border-t border-border'}`}
            >
              {resuming ? (
                <span className="flex h-7 items-center px-2 text-xs font-medium text-text">{agentLabel}</span>
              ) : (
                <Dropdown
                  label="Agent"
                  trigger={<><AgentLogo agent={agent} /><ChipLabel strong>{agentLabel}</ChipLabel></>}
                  triggerClassName={chip}
                  menuClassName="w-72"
                >
                  {(hide) =>
                    AGENTS.filter(a => a.value !== handoff?.source).map((a) => {
                      const status = agentStatuses?.find((item) => item.kind === a.value);
                      const installed = status?.installed !== false;
                      return (
                        <MenuOption
                          key={a.value}
                          selected={agent === a.value}
                          label={<span className="flex items-center gap-2"><AgentLogo agent={a.value} />
                            {installed ? a.label : `${a.label} (not installed)`}</span>}
                          hint={installed ? agentHint(a.value, settings) : 'CLI not detected on PATH.'}
                          onSelect={() => {
                            if (a.value !== agent) pickAgent(a.value);
                            hide();
                          }}
                        />
                      );
                    })
                  }
                </Dropdown>
              )}

              <ToolbarDivider />

              <Dropdown
                label="Model"
                trigger={<ChipLabel>{modelChip}</ChipLabel>}
                triggerClassName={chip}
                menuClassName="w-72"
                onOpenChange={(opened) => setShowOlderModels(opened && Boolean(selectedModelChoice?.legacy))}
              >
                {(hide) => (
                  <>
                    <MenuHeading>Model</MenuHeading>
                    {primaryModels.map((m) => (
                      <MenuOption
                        key={m.value}
                        selected={Boolean(model) && selectedModelChoice?.value === m.value}
                        label={m.label}
                        onSelect={() => {
                          pickModel(m.value);
                          if (!effortChoicesFor(agent, m.value, claudeModels, codexModels, antigravityModels).length) hide();
                        }}
                      />
                    ))}
                    {legacyModels.length > 0 && (
                      <div className="mt-0.5 border-t border-border/60 pt-0.5">
                        <button
                          type="button"
                          role="menuitem"
                          data-menu-item
                          aria-expanded={showOlderModels}
                          onClick={() => setShowOlderModels((v) => !v)}
                          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-muted hover:bg-hover hover:text-text focus-visible:bg-hover focus-visible:outline-none"
                        >
                          <span className="flex size-4 shrink-0 items-center justify-center">
                            <Icon name="chevron" size={11} className={`transition-transform ${showOlderModels ? 'rotate-90' : ''}`} />
                          </span>
                          <span className="flex-1">Older versions</span>
                          <span className="tabular-nums text-[11px] text-faint">{legacyModels.length}</span>
                        </button>
                        {showOlderModels &&
                          legacyModels.map((m) => (
                            <MenuOption
                              key={m.value}
                              selected={Boolean(model) && selectedModelChoice?.value === m.value}
                              label={m.label}
                              onSelect={() => {
                                pickModel(m.value);
                                if (!effortChoicesFor(agent, m.value, claudeModels, codexModels, antigravityModels).length) hide();
                              }}
                            />
                          ))}
                      </div>
                    )}
                    {freeModel && (
                      <div className="px-2 py-1.5">
                        <input
                          aria-label="Model ID"
                          className={menuInput}
                          value={modelChoices.some((m) => m.value === model) ? '' : model}
                          onChange={(e) => pickModel(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              hide();
                            }
                          }}
                          placeholder={codex ? 'Other model ID (choose in Codex with /model)' : 'Model ID'}
                        />
                      </div>
                    )}
                    {effortChoices.length > 0 && (
                      <>
                        <MenuSeparator />
                        <MenuHeading>Effort</MenuHeading>
                        <div role="radiogroup" aria-label="Effort" className="flex gap-0.5 px-1.5 pb-1.5">
                          {effortChoices.map((value) => (
                            <button
                              key={value}
                              type="button"
                              role="radio"
                              aria-checked={effort === value}
                              data-menu-item
                              onClick={() => {
                                setEffort(value);
                                hide();
                              }}
                              className={`h-7 flex-1 rounded-md px-1 text-xs whitespace-nowrap focus-visible:outline-none ${
                                effort === value
                                  ? 'bg-accent/12 font-medium text-accent'
                                  : 'text-muted hover:bg-hover hover:text-text focus-visible:bg-hover'
                              }`}
                            >
                              {effortLabel(value)}
                            </button>
                          ))}
                        </div>
                      </>
                    )}
                    <MenuSeparator />
                    <MenuOption
                      selected={!model && !effort}
                      label={`${agentLabel} default`}
                      meta={defaultChoice?.label}
                      hint={effortChoices.length || claude || codex ? 'Uses the model and effort set in the CLI.' : 'Uses the model set in the CLI.'}
                      onSelect={() => {
                        setModel('');
                        setEffort('');
                        hide();
                      }}
                    />
                  </>
                )}
              </Dropdown>

              <Dropdown
                label="Permission mode"
                trigger={<ChipLabel>{modeLabel}</ChipLabel>}
                triggerClassName={chip}
                menuClassName="w-80"
              >
                {(hide) => (
                  <>
                    <MenuHeading>Permissions</MenuHeading>
                    {modes.map((m, i) => (
                      <div key={m.value || 'default'}>
                        {i === modes.length - 1 && <MenuSeparator />}
                        <MenuOption
                          selected={mode === m.value}
                          label={m.label}
                          hint={m.hint}
                          onSelect={() => {
                            setMode(m.value);
                            hide();
                          }}
                        />
                      </div>
                    ))}
                  </>
                )}
              </Dropdown>

              {claude && (
                <Dropdown
                  label="Load profile"
                  trigger={<ChipLabel>{profileLabel}</ChipLabel>}
                  triggerClassName={chip}
                  menuClassName="w-80"
                >
                  {(hide) => (
                    <>
                      <div className="flex items-baseline justify-between pr-2">
                        <MenuHeading>Load profile</MenuHeading>
                        <span className="text-[10.5px] text-faint">startup tokens</span>
                      </div>
                      {PROFILES.map((p) => (
                        <MenuOption
                          key={p.value}
                          selected={profile === p.value}
                          label={p.label}
                          hint={p.hint}
                          meta={p.tokens}
                          onSelect={() => {
                            setBasePreset(p.value);
                            setSelection(null);
                            setShowLoad(false);
                            hide();
                          }}
                        />
                      ))}
                      <MenuSeparator />
                      <MenuOption
                        selected={profile === 'custom'}
                        label="Customize…"
                        hint="Choose servers, plugins and tools one by one."
                        onSelect={() => {
                          setSelection(current);
                          setShowLoad(true);
                          hide();
                        }}
                      />
                      <p className="px-2 pt-1.5 pb-1 text-[11px] leading-snug text-faint">
                        Typical baseline estimates; actual tokens vary by installed MCP servers and connectors. AgentVan memory works with every profile.
                      </p>
                    </>
                  )}
                </Dropdown>
              )}

              {codex && (
                <Dropdown
                  label="Display mode"
                  trigger={<ChipLabel>{DISPLAY_MODES.find((d) => d.value === codexDisplayMode)?.label}</ChipLabel>}
                  triggerClassName={chip}
                  menuClassName="w-72"
                >
                  {(hide) =>
                    DISPLAY_MODES.map((d) => (
                      <MenuOption
                        key={d.value}
                        selected={codexDisplayMode === d.value}
                        label={d.label}
                        hint={d.hint}
                        onSelect={() => {
                          setCodexDisplayMode(d.value);
                          hide();
                        }}
                      />
                    ))
                  }
                </Dropdown>
              )}

              {!resuming && tabGroups.length > 0 && (
                <Dropdown
                  label="Tab group"
                  trigger={
                    <>
                      {group && <TabGroupDot color={group.color} />}
                      <ChipLabel>{group?.name ?? 'No group'}</ChipLabel>
                    </>
                  }
                  triggerClassName={chip}
                  menuClassName="w-56"
                >
                  {(hide) => (
                    <>
                      <MenuHeading>Tab group</MenuHeading>
                      <MenuOption
                        selected={!group}
                        label="No group"
                        onSelect={() => {
                          setGroupId(null);
                          hide();
                        }}
                      />
                      {tabGroups.map((item) => (
                        <MenuOption
                          key={item.id}
                          selected={item.id === group?.id}
                          label={
                            <span className="flex items-center gap-2">
                              <TabGroupDot color={item.color} />
                              <span className="min-w-0 wrap-break-word">{item.name}</span>
                            </span>
                          }
                          onSelect={() => {
                            setGroupId(item.id);
                            hide();
                          }}
                        />
                      ))}
                    </>
                  )}
                </Dropdown>
              )}
            </div>
          </div>
        )}

        {claude && showLoad && (
          <div className="-mt-2">
            <div className="flex items-baseline justify-between">
              <span className="text-xs font-medium text-muted">What this session loads</span>
              <button type="button" onClick={() => setShowLoad(false)} className="text-xs font-medium text-accent hover:underline">
                Hide
              </button>
            </div>
            <LoadPicker selection={current} options={options} loading={optionsLoading} onChange={setSelection} />
          </div>
        )}

        {draft === 'empty' && (
          <p role="status" className="-mt-2 text-xs text-attention">
            No indexed conversation or summary yet. Write a handoff above or reopen Switch Agent after indexing.
          </p>
        )}

        {selectedAgentMissing && (
          <p role="alert" className="-mt-2 rounded-md border border-attention/40 bg-attention-soft px-3 py-2 text-xs text-attention">
            <strong>{agentLabel}</strong> was not detected on your PATH. Install its CLI or switch to an installed agent above.
          </p>
        )}

        {geminiKeyMissing && (
          <p className="-mt-2 flex flex-wrap items-center gap-x-2 text-xs text-muted">
            <span>No Gemini API key configured; Gemini CLI login will be used.</span>
            <button
              type="button"
              onClick={() => {
                close();
                setSettingsTab('integrations');
              }}
              className="font-medium text-accent hover:underline"
            >
              Add API key
            </button>
          </p>
        )}

        {error && (
          <p role="alert" className="-mt-2 text-xs text-error">
            {error}
          </p>
        )}

        {/* ④ Footer */}
        <footer className="flex items-center gap-2">
          {!shell && !resuming && !handoff && (
            <button
              type="button"
              className="mr-auto text-xs text-muted hover:text-accent"
              onClick={() => openOrchestrator({ cwd: cwd || undefined, goal: prompt || undefined })}
            >
              Open Orchestrator →
            </button>
          )}
          <button type="button" disabled={openingTerminal} onClick={close} className="ml-auto h-8 rounded-md px-3 text-[13px] text-muted hover:bg-raised hover:text-text">
            Cancel
          </button>
          <button
            type="submit"
            disabled={!canStart}
            title={cwd.trim() ? undefined : 'Choose a project first'}
            className="flex h-8 items-center gap-2 rounded-md bg-accent px-4 text-[13px] font-semibold text-accent-text shadow-sm hover:opacity-90 disabled:opacity-50"
          >
            {busy ? 'Starting…' : handoff ? `Start with ${agentLabel}` : shell ? 'Open terminal' : resuming ? (heavy ? 'Resume anyway' : 'Resume') : 'Start'}
            {!busy && (
              <kbd className="font-sans text-[11px] font-medium opacity-70">{IS_MAC ? '⌘↵' : 'Ctrl ↵'}</kbd>
            )}
          </button>
        </footer>
      </form>
    </dialog>
  );
}

function ChipLabel({ children, strong = false }: { children: ReactNode; strong?: boolean }) {
  return (
    <>
      <span className={`truncate ${strong ? 'font-medium text-text' : ''}`}>{children}</span>
      <Icon name="chevron" size={12} className="rotate-90 opacity-60" />
    </>
  );
}

function ToolbarDivider() {
  return <span aria-hidden className="mx-1 h-4 w-px bg-border" />;
}

function agentHint(agent: Agent, settings: SettingsDTO | null): string {
  switch (agent) {
    case 'claude-code':
      return 'Uses your Claude Code login.';
    case 'codex':
      return 'Uses your local Codex login. Approve AgentVan hooks with /hooks if asked.';
    case 'gemini':
      if (!settings?.geminiApiKeyMasked) return 'Uses Gemini CLI login, or an API key from Settings.';
      return `API key active (${settings.geminiApiKeyMasked}${
        settings.geminiApiKeySource === 'settings' ? ' · Settings' : settings.geminiApiKeySource === 'env' ? ' · env' : ' · .env'
      }).`;
    case 'antigravity':
      return 'Uses your local agy account; status and memory connect through the agentvan plugin.';
  }
}

/** Whether a model has effort levels to pick next; if not, the model menu closes on selection. */
function effortChoicesFor(
  agent: Agent,
  model: string,
  claudeModels: AgentModelChoice[],
  codexModels: AgentModelChoice[],
  antigravityModels: AgentModelChoice[],
): string[] {
  if (agent === 'claude-code') {
    const choice = findModelChoice(claudeModels, model);
    if (choice) return choice.efforts;
    return defaultModelChoice(claudeModels)?.efforts ?? EFFORT_CHOICES.map((e) => e.value);
  }
  if (agent === 'codex') {
    const efforts = codexModels.find((m) => m.value === model)?.efforts;
    return efforts?.length ? efforts : EFFORT_CHOICES.map((e) => e.value);
  }
  if (agent === 'antigravity') return antigravityModels.find((m) => m.value === model)?.efforts ?? [];
  return [];
}
