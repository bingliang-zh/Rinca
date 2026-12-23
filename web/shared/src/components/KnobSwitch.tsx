import Switch from '@mui/material/Switch';
import type { MouseEvent, ReactNode } from 'react';
import styles from './KnobSwitch.module.css';

/*
 * KnobSwitch — the hub's MUI switch primitive.
 *
 * Geometry (defined by the adjacent CSS Module):
 *   size     root    padding  knob  knob face
 *   default  48x30   7        24    round (sun/moon glyphs)
 *   wide     56x34   7        32    round (TXT/MD labels)
 *
 * The knob travels root-edge to root-edge (TRAVEL = rootW - knob = 24 for
 * both sizes). checkedSide selects which root edge the CHECKED state sits
 * on; 'left' is the hub default, both hub switches use 'right' with the
 * rest state on the left (appearance: dark/moon at rest, light/sun
 * checked; display: TXT at rest, MD checked).
 *
 * Behavior: the whole component is the trigger, and each click reaches
 * exactly one toggle path:
 *  - Track: MUI attaches its event props to the switch base only (the
 *    knob-face span), so the track is covered by the hub wrapper's own
 *    delegated click.
 *  - Knob face: MUI's hidden checkbox (opacity 0, full switch-base size,
 *    z-index 1) sits on top of the knob face and the browser toggles it
 *    natively, whose change runs MUI's onChange. The wrapper's delegated
 *    click must ignore everything inside the switch base, or the toggle
 *    would fire twice (net no-op).
 * The focus ring lands on the knob face.
 */
export type KnobSwitchSize = 'default' | 'wide' | 'compact';
export type KnobSwitchSide = 'left' | 'right';

export function KnobSwitch({
  checked,
  onToggle,
  label,
  title,
  icon,
  checkedIcon,
  size = 'default',
  checkedSide = 'left',
  className,
  inputAriaHidden = false,
  disabled = false,
}: {
  checked: boolean;
  onToggle: (next: boolean) => void;
  label: string;
  title?: string;
  icon: ReactNode;
  checkedIcon: ReactNode;
  size?: KnobSwitchSize;
  checkedSide?: KnobSwitchSide;
  className?: string;
  /** Let a semantic wrapper own the switch role (useful for compound controls). */
  inputAriaHidden?: boolean;
  /** A disabled switch stays visible and readable but never toggles: the
   *  input's disabled attribute kills the knob-face path and the delegated
   *  track handler is a no-op (DESIGN §4). */
  disabled?: boolean;
}) {
  // See the Behavior note above: the wrapper is the single delegated
  // trigger for the track (and anywhere the hidden checkbox does not
  // cover), and clicks landing inside the switch base / on the input are
  // owned by MUI's native checkbox path — skipping them here keeps every
  // visible click toggling exactly once.
  const handleRootClick = (event: MouseEvent<HTMLElement>) => {
    if (disabled) return;
    const target = event.target as HTMLElement;
    if (target.closest('.MuiSwitch-switchBase') || target.closest('input')) return;
    onToggle(!checked);
  };
  return (
    <span
      className={[disabled && styles.disabled, className].filter(Boolean).join(' ')}
      data-knob-switch=""
      data-tooltip={title}
      onClick={handleRootClick}
    >
      <Switch
        className={[styles.switch, size === 'wide' && styles.wide, size === 'compact' && styles.compact, checkedSide === 'right' && styles.right].filter(Boolean).join(' ')}
        checked={checked}
        disabled={disabled}
        onChange={() => onToggle(!checked)}
        disableRipple
        icon={<span className={styles.icon}>{icon}</span>}
        checkedIcon={<span className={styles.icon}>{checkedIcon}</span>}
        slotProps={{
          input: {
            'aria-label': label,
            ...(inputAriaHidden ? { 'aria-hidden': true, tabIndex: -1 } : {}),
          },
        }}
      />
    </span>
  );
}
