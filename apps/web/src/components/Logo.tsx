import { useId } from 'react';

/**
 * The AgentVan mark: dark terminal bezel carrying an autonomous van with a glowing `>_` terminal bay.
 * Matches public/logo.svg (favicon) and apps/desktop/build/icon.svg (desktop app icon).
 */
export function Logo({ size = 34, className = '' }: { size?: number; className?: string }) {
  const uid = useId();
  const bezelId = `${uid}-bezel`;
  const screenId = `${uid}-screen`;
  const bodyId = `${uid}-body`;

  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden className={className}>
      <defs>
        <linearGradient id={bezelId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#3e434e" />
          <stop offset="100%" stopColor="#1c1f26" />
        </linearGradient>
        <linearGradient id={screenId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#11151d" />
          <stop offset="100%" stopColor="#080a0f" />
        </linearGradient>
        <linearGradient id={bodyId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#f6f8fc" />
          <stop offset="100%" stopColor="#d7deea" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="7" fill={`url(#${bezelId})`} />
      <rect
        x="0.5"
        y="0.5"
        width="31"
        height="31"
        rx="6.5"
        fill="none"
        stroke="#ffffff"
        strokeOpacity="0.18"
        strokeWidth="0.75"
      />
      <rect
        x="2.2"
        y="2.2"
        width="27.6"
        height="27.6"
        rx="5.3"
        fill={`url(#${screenId})`}
        stroke="#ffffff"
        strokeOpacity="0.1"
        strokeWidth="0.5"
      />

      {/* Agent beacon stem */}
      <line x1="11.6" y1="7.4" x2="11.6" y2="10.0" stroke="#9aa3b2" strokeWidth="1.3" strokeLinecap="round" />

      {/* Van body */}
      <path
        d="M5.2 11.9 C5.2 10.46 6.36 9.3 7.8 9.3 H19.7 C20.65 9.3 21.54 9.75 22.1 10.52 L25.55 15.25 C26.04 15.92 26.3 16.73 26.3 17.56 V19.6 C26.3 20.65 25.45 21.5 24.4 21.5 H6.9 C5.96 21.5 5.2 20.74 5.2 19.8 Z"
        fill={`url(#${bodyId})`}
      />

      {/* Beacon head */}
      <circle cx="11.6" cy="6.6" r="1.25" fill="var(--lime)" />

      {/* Terminal cargo window + >_ prompt */}
      <rect x="6.9" y="11.0" width="10.6" height="6.4" rx="1.5" fill="#0d1017" />
      <path
        d="M8.8 12.75 L11.0 14.25 L8.8 15.75"
        fill="none"
        stroke="var(--lime)"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <line x1="12.3" y1="15.75" x2="15.2" y2="15.75" stroke="var(--lime)" strokeWidth="1.45" strokeLinecap="round" />

      {/* Front cab windshield */}
      <path
        d="M19.1 11.0 H20.15 C20.6 11.0 21.02 11.22 21.28 11.58 L23.95 15.25 C24.22 15.62 23.96 16.15 23.5 16.15 H19.1 C18.77 16.15 18.5 15.88 18.5 15.55 V11.6 C18.5 11.27 18.77 11.0 19.1 11.0 Z"
        fill="#182235"
      />
      <path d="M19.25 11.5 H20.08 L23.1 15.65 H19.25 Z" fill="#8db0fa" fillOpacity="0.88" />

      {/* Headlight */}
      <rect x="24.85" y="17.45" width="1.6" height="1.8" rx="0.65" fill="var(--lime)" />

      {/* Wheels */}
      <circle cx="10.4" cy="21.6" r="3.15" fill="#0c0f15" />
      <circle cx="10.4" cy="21.6" r="2.15" fill="var(--lime)" />
      <circle cx="10.4" cy="21.6" r="0.88" fill="#0c0f15" />

      <circle cx="21.1" cy="21.6" r="3.15" fill="#0c0f15" />
      <circle cx="21.1" cy="21.6" r="2.15" fill="var(--lime)" />
      <circle cx="21.1" cy="21.6" r="0.88" fill="#0c0f15" />
    </svg>
  );
}
