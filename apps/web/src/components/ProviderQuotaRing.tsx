import { PROVIDER_QUOTA_SLOTS, type ProviderQuotaSlotView, type QuotaTone } from '../providerQuota.ts';

// Rotate one rounded sector about the origin. Give the small rail icon wider
// gutters so neighboring providers stay distinct even when their tones match.
const RAIL_SLICE = 'M-6.26 -6.81 A9.25 9.25 0 0 1 6.26 -6.81 Q7.1 -5.9 6.1 -5.37 L0.45 -2.11 Q0 -1.85 -0.45 -2.11 L-6.1 -5.37 Q-7.1 -5.9 -6.26 -6.81Z';
const PANEL_SLICE = 'M-7.76 -7 A10.45 10.45 0 0 1 7.76 -7 Q8.75 -6.1 7.49 -5.31 L0.55 -1.3 Q0 -0.98 -0.55 -1.3 L-7.49 -5.31 Q-8.75 -6.1 -7.76 -7Z';

const TONE_COLOR: Record<QuotaTone, string> = {
  available: 'color-mix(in srgb, var(--done) 68%, var(--muted))',
  low: 'color-mix(in srgb, var(--attention) 68%, var(--muted))',
  critical: 'color-mix(in srgb, var(--error) 85%, var(--muted))',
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
  const compact = size <= 24;
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={size}
      height={size}
      viewBox="-12 -12 24 24"
      fill="currentColor"
      fillOpacity={0.24}
      stroke="currentColor"
      strokeWidth={compact ? 1.6 : 0.65}
      strokeLinejoin="round"
      className={`shrink-0 ${className}`}
    >
      {PROVIDER_QUOTA_SLOTS.map((def, index) => {
        const slot = slots[index];
        const tone = slot?.tone ?? 'unavailable';
        return (
          <path
            key={def.agent}
            d={compact ? RAIL_SLICE : PANEL_SLICE}
            color={TONE_COLOR[tone]}
            transform={def.rotation ? `rotate(${def.rotation})` : undefined}
          />
        );
      })}
    </svg>
  );
}
