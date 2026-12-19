import type { SessionDTO } from '@agentvan/shared';
import { useStore } from '../store.ts';
import { Dropdown, MenuHeading, MenuOption } from './Dropdown.tsx';
import { Icon } from './Icon.tsx';
import { AGENTS } from './Launcher.tsx';

export function SwitchAgent({ session, compact = false }: { session: SessionDTO; compact?: boolean }) {
  const openLauncher = useStore(s => s.openLauncher);
  const source = AGENTS.find(a => a.value === session.agentKind);
  const cwd = session.cwd;
  if (!source || !cwd) return null;

  return (
    <Dropdown
      label="Switch Agent"
      trigger={
        <span className="flex items-center gap-1.5" title="Switch Agent">
          <Icon name="switch" size={14} />
          {!compact && <span>Switch Agent</span>}
        </span>
      }
      triggerClassName="flex h-8 shrink-0 items-center rounded-md border border-border px-2.5 text-xs font-medium text-muted hover:bg-raised hover:text-text"
      menuClassName="w-56"
    >
      {(hide) => (
        <>
          <MenuHeading>Continue with</MenuHeading>
          {AGENTS.filter(a => a !== source).map(target => (
            <MenuOption
              key={target.value}
              label={target.label}
              onSelect={() => {
                hide();
                openLauncher({
                  cwd,
                  handoff: { id: session.id, source: source.value, target: target.value },
                });
              }}
            />
          ))}
        </>
      )}
    </Dropdown>
  );
}
