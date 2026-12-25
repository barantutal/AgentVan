import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { IS_MAC } from '../format.ts';
import { enableNotifications, notificationState } from '../notifications.ts';
import { useStore } from '../store.ts';
import { setThemePref, type ThemePref, useThemePref } from '../theme.ts';
import { hasUpdateIndicator, useUpdateStore } from '../updates.ts';
import { Icon, type IconName } from './Icon.tsx';

const MARGIN = 8;
const GAP = 10;

const THEMES: ReadonlyArray<{ value: ThemePref; label: string }> = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];
const THEME_ICON: Record<ThemePref, IconName> = { system: 'monitor', dark: 'moon', light: 'sun' };

const row = 'flex h-[34px] w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px]';
const action = `${row} hover:bg-hover focus-visible:bg-hover focus-visible:outline-none`;

/**
 * The rail's last button: settings, shortcuts, theme, notifications, sleep and daemon status in one menu,
 * so rarely used preferences and passive status do not each hold a permanent slot in the rail.
 */
export function RailMenu({ triggerClassName }: { triggerClassName: string }) {
  const connected = useStore((s) => s.connected);
  const sleep = useStore((s) => s.sleep);
  const sleepBusy = useStore((s) => s.sleepBusy);
  const setSleepDisabled = useStore((s) => s.setSleepDisabled);
  const setSettingsTab = useStore((s) => s.setSettingsTab);
  const setShortcutsOpen = useStore((s) => s.setShortcutsOpen);
  const theme = useThemePref();
  const updateStatus = useUpdateStore((s) => s.status);
  const updateIndicator = hasUpdateIndicator(updateStatus);
  const updateReady = updateStatus?.state === 'downloaded' || updateStatus?.state === 'postponed';

  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [notifications, setNotifications] = useState(notificationState);

  // Beside the rail, bottom-aligned with the trigger and kept inside the viewport.
  const position = useCallback(() => {
    const trigger = triggerRef.current;
    const popover = popoverRef.current;
    if (!trigger || !popover) return;
    const rect = trigger.getBoundingClientRect();
    const left = Math.min(rect.right + GAP, window.innerWidth - popover.offsetWidth - MARGIN);
    const top = Math.min(rect.bottom - popover.offsetHeight, window.innerHeight - popover.offsetHeight - MARGIN);
    popover.style.left = `${Math.max(MARGIN, left)}px`;
    popover.style.top = `${Math.max(MARGIN, top)}px`;
  }, []);

  useEffect(() => {
    const popover = popoverRef.current;
    if (!popover) return;
    const onToggle = (event: Event) => {
      const next = (event as ToggleEvent).newState === 'open';
      setOpen(next);
      if (next) {
        // The permission may have been changed in the browser's own settings since the last look.
        setNotifications(notificationState());
        position();
      }
    };
    popover.addEventListener('toggle', onToggle);
    return () => popover.removeEventListener('toggle', onToggle);
  }, [position]);

  // Rows come and go with sleep support and notification permission, which changes the height.
  useEffect(() => {
    if (!open) return;
    position();
    window.addEventListener('resize', position);
    return () => window.removeEventListener('resize', position);
  }, [open, position, notifications, sleep?.supported]);

  const close = () => popoverRef.current?.hidePopover();

  const needsAttention = updateIndicator || notifications === 'default';
  const label = updateIndicator && updateStatus?.latestVersion
    ? `Settings and more (AgentVan ${updateStatus.latestVersion} update available)`
    : notifications === 'default'
      ? 'Settings and more (notifications are off)'
      : 'Settings and more';

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        popoverTarget={popoverId}
        aria-expanded={open}
        aria-controls={popoverId}
        aria-haspopup="dialog"
        aria-label={label}
        data-tip={updateIndicator ? 'Settings & more · update available' : 'Settings & more'}
        className={`${triggerClassName} ${open ? 'bg-raised text-text' : ''}`}
      >
        <Icon name="settings" />
        {needsAttention && (
          <span
            aria-hidden
            className={`absolute right-2 top-2 size-2 rounded-full ${
              !updateIndicator ? 'bg-lime' : updateReady ? 'bg-accent' : 'bg-attention'
            }`}
          />
        )}
      </button>

      <div
        id={popoverId}
        ref={popoverRef}
        popover="auto"
        role="dialog"
        aria-label="Settings and more"
        className="fixed inset-auto m-0 w-[min(292px,calc(100vw-72px))] rounded-[14px] border border-hover bg-bg p-1.5 text-text shadow-2xl"
      >
        <div className="flex items-center gap-2 px-2.5 pb-2.5 pt-2 text-xs text-muted">
          <span aria-hidden className={`size-[7px] shrink-0 rounded-full ${connected ? 'bg-done' : 'bg-error'}`} />
          <span className="min-w-0 truncate">{connected ? 'Daemon running' : 'No connection to daemon, retrying'}</span>
          {connected && <span className="ml-auto shrink-0 font-mono text-[11px] text-faint">{window.location.host}</span>}
        </div>

        <div className="my-1 h-px bg-border" />

        <button
          type="button"
          className={action}
          onClick={() => {
            close();
            setSettingsTab(updateIndicator ? 'updates' : 'general');
          }}
        >
          <Icon name="settings" size={16} className="text-muted" />
          Settings
          {updateIndicator && (
            <span className={`ml-auto shrink-0 text-[11.5px] font-medium ${updateReady ? 'text-accent' : 'text-attention'}`}>
              {updateStatus?.latestVersion ? `Update ${updateStatus.latestVersion}` : 'Update available'}
            </span>
          )}
        </button>
        <button
          type="button"
          className={action}
          onClick={() => {
            close();
            setShortcutsOpen(true);
          }}
        >
          <Icon name="help" size={16} className="text-muted" />
          Keyboard shortcuts
          <kbd className="ml-auto shrink-0 rounded-[5px] border border-border bg-raised px-[5px] py-px font-sans text-[10.5px] text-muted">
            {IS_MAC ? '⌘/' : 'Ctrl /'}
          </kbd>
        </button>

        <div className="my-1 h-px bg-border" />

        <div className={row}>
          <Icon name={THEME_ICON[theme]} size={16} className="text-muted" />
          Theme
          <div role="radiogroup" aria-label="Theme" className="ml-auto flex shrink-0 rounded-lg border border-border bg-panel p-0.5">
            {THEMES.map((option) => (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={theme === option.value}
                onClick={() => setThemePref(option.value)}
                className={`h-6 rounded-md px-2 text-[11.5px] ${
                  theme === option.value ? 'bg-hover font-semibold text-text' : 'text-muted hover:text-text'
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        {notifications === 'default' && (
          <button
            type="button"
            title="Get notified when a session asks you something or finishes"
            className={action}
            onClick={() => void enableNotifications().then(setNotifications)}
          >
            <Icon name="bell-off" size={16} className="text-muted" />
            Notifications
            <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[11.5px] font-medium text-accent">
              <span aria-hidden className="size-2 rounded-full bg-lime" />
              Turn on
            </span>
          </button>
        )}
        {(notifications === 'granted' || notifications === 'denied') && (
          <div
            className={row}
            title={
              notifications === 'denied'
                ? 'Notifications are blocked in the browser. You can allow them in site settings; until then desktop notifications come from the daemon.'
                : 'You are notified when a session asks you something or finishes. Choose which in Settings.'
            }
          >
            <Icon name={notifications === 'denied' ? 'bell-off' : 'bell'} size={16} className="text-muted" />
            Notifications
            <span className={`ml-auto shrink-0 text-[11.5px] ${notifications === 'denied' ? 'text-faint' : 'text-done'}`}>
              {notifications === 'denied' ? 'Blocked in browser' : 'On'}
            </span>
          </div>
        )}

        {sleep?.supported && (
          <button
            type="button"
            role="switch"
            aria-checked={sleep.sleepDisabled}
            disabled={!connected || sleepBusy}
            title="Runs sudo pmset -a disablesleep. Prevents sleep even with the lid closed."
            onClick={() => void setSleepDisabled(!sleep.sleepDisabled)}
            className={`${action} disabled:opacity-50`}
          >
            <Icon name="coffee" size={16} className="text-muted" />
            Prevent system sleep
            <span
              aria-hidden
              className={`ml-auto flex h-5 w-9 shrink-0 items-center rounded-full border px-0.5 transition-colors ${
                sleep.sleepDisabled ? 'border-accent bg-accent' : 'border-border bg-raised'
              }`}
            >
              <span
                className={`size-3.5 rounded-full transition-transform ${
                  sleep.sleepDisabled ? 'translate-x-4 bg-accent-text' : 'bg-muted'
                }`}
              />
            </span>
          </button>
        )}
      </div>
    </>
  );
}
