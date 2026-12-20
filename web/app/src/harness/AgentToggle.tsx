import { KnobSwitch } from '@hub/shared';

/** Use the same shared switch geometry as Chat's parameter controls. */
export function AgentToggle({ label, checked, disabled, onToggle }: {
  label: string; checked: boolean; disabled?: boolean; onToggle: (next: boolean) => void;
}) {
  return <KnobSwitch label={label} checked={checked} disabled={disabled} onToggle={onToggle} checkedSide="right"
    icon={<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 8h8" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>}
    checkedIcon={<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="m3 8 3 3 7-7" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>} />;
}
