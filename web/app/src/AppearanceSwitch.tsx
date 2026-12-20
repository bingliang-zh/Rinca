import type { SVGProps } from 'react';
import { KnobSwitch } from '@hub/shared';

/** Small sun glyph shown on the knob while light appearance is active. */
function SunIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
      {...props}
    >
      <circle cx="12" cy="12" r="4.2" />
      <path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M18.7 5.3l-2.1 2.1M7.4 16.6l-2.1 2.1" />
    </svg>
  );
}

/** Small crescent moon glyph shown on the knob while dark appearance is active. */
function MoonIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      {...props}
    >
      <path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8Z" />
    </svg>
  );
}

/**
 * Light/dark appearance toggle: the hub's KnobSwitch with a moon while dark
 * is active and a sun while light is active (moon on the LEFT, sun on the
 * RIGHT). The switch is CHECKED while light is active (checked = the right
 * side); dark is the rest state on the left.
 */
export function AppearanceToggle({
  isDark,
  onChange,
  label,
  title,
}: {
  isDark: boolean;
  onChange: () => void;
  label: string;
  title?: string;
}) {
  const isLightMode = !isDark;
  return (
    <span className="appearance-toggle">
      <KnobSwitch
        checked={isLightMode}
        checkedSide="right"
        onToggle={onChange}
        label={label}
        title={title}
        icon={<MoonIcon data-icon="moon" />}
        checkedIcon={<SunIcon data-icon="sun" />}
      />
    </span>
  );
}
