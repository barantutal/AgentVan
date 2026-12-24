import { PROVIDER_QUOTA_SLOTS, type ProviderQuotaSlotView, type QuotaTone } from '../providerQuota.ts';

/**
 * Shared 112-degree top arc (8-degree gap at each 120-degree boundary) on a radius-50 circle.
 * Rotated 0° (Codex, 12 o'clock), 120° (Antigravity, 4 o'clock), 240° (Claude, 8 o'clock).
 */
const TOP_ARC_PATH = 'M-41.45 -27.96 A50 50 0 0 1 41.45 -27.96';

const TONE_STROKE: Record<QuotaTone, string> = {
  available: 'var(--done)',
  low: 'var(--attention)',
  critical: 'var(--error)',
  unavailable: 'var(--faint)',
};

export function ProviderQuotaRing({
  slots,
  size,
  className = '',
}: {
  slots: readonly ProviderQuotaSlotView[];
  size: number;
  className?: string;
}) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={size}
      height={size}
      viewBox="-60 -60 120 120"
      fill="none"
      className={`shrink-0 ${className}`}
    >
      {PROVIDER_QUOTA_SLOTS.map((def, index) => {
        const slot = slots[index];
        const tone = slot?.tone ?? 'unavailable';
        return (
          <path
            key={def.agent}
            d={TOP_ARC_PATH}
            stroke={TONE_STROKE[tone]}
            strokeWidth={16}
            strokeLinecap="butt"
            transform={def.rotation ? `rotate(${def.rotation})` : undefined}
          />
        );
      })}
    </svg>
  );
}
