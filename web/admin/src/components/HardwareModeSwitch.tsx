import { useState } from 'react';
import { CircularProgress, ToggleButton, ToggleButtonGroup, Typography } from '@mui/material';
import { DoubleConfirmDialog } from '@hub/shared';
import type { HardwareControlStatus } from '../../../../server/src/hardwareControl';

export function HardwareModeSwitch({
  targetId,
  status,
  enabled,
  stale = false,
  onSetMode,
}: {
  targetId: string;
  status: HardwareControlStatus | null;
  enabled: boolean;
  stale?: boolean;
  onSetMode: (mode: string) => Promise<void>;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [targetMode, setTargetMode] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);
  const modes = status?.modes ?? [];
  const staleStatus = stale || !status?.enabled;
  const selected = modes.find((mode) => mode.id === status?.observedMode) ?? null;
  const pendingMode = modes.find((mode) => mode.id === targetMode) ?? null;
  const pending = starting || status?.operation?.state === 'pending';
  const currentLabel = selected?.label
    ?? (status?.observedMode === 'mixed' ? 'Mixed / transition incomplete' : status?.observedMode ?? 'Unknown');
  const targetLabel = pendingMode?.label ?? currentLabel;
  const error = requestError ?? (status?.operation?.state === 'failed' ? status.operation.errorCode ?? 'transition_failed' : status?.errorCode) ?? (staleStatus ? 'status_unavailable' : null);
  const hint = pending
    ? `Switching to ${targetLabel}…`
    : !error
      ? `Current: ${currentLabel}`
      : error === 'status_unavailable'
        ? 'Status unavailable'
        : `Switch failed: ${error}`;

  const confirm = async () => {
    setStarting(true);
    setRequestError(null);
    if (!pendingMode) return;
    try {
      await onSetMode(pendingMode.id);
      setAnchor(null);
      setTargetMode(null);
    } catch (cause) {
      setRequestError(cause instanceof Error ? cause.message : 'transition_failed');
    } finally {
      setStarting(false);
    }
  };

  if (!enabled) return null;
  return (
    <>
      <span className="hardware-mode-switch-wrap" data-tooltip={hint}>
          <span className="hardware-mode-control" data-pending={pending || undefined}>
            {pending ? <CircularProgress className="hardware-mode-progress" color="inherit" size={14} aria-label="Mode transition pending" /> : null}
            <ToggleButtonGroup
              className="hardware-mode-choice"
              size="small"
              exclusive
              disabled={staleStatus}
              value={selected ? status?.observedMode : ''}
              aria-label={`${targetId} mode`}
              aria-busy={pending}
              onChange={(event, nextMode: string | null) => {
                if (nextMode === null) return;
                setRequestError(null);
                setTargetMode(nextMode);
                setAnchor(event.currentTarget as HTMLElement);
              }}
            >
              {modes.map((mode) => (
                <ToggleButton key={mode.id} value={mode.id} disabled={pending || staleStatus || Boolean(status?.errorCode)}>
                  {mode.compactLabel}
                </ToggleButton>
              ))}
            </ToggleButtonGroup>
          </span>
      </span>
      <DoubleConfirmDialog anchor={anchor} title={pendingMode?.id === 'basalt-comfyui' ? 'Switch to Hybrid mode (Basalt + ComfyUI + BreezeTTS)?' : `Switch to ${targetLabel}?`}
        confirmLabel={starting ? 'Starting…' : 'Confirm switch'} busy={!!pending} disabled={staleStatus}
        onClose={() => { setAnchor(null); setTargetMode(null); }} onConfirm={() => void confirm()}>
        <Typography variant="body2" color="text.secondary">Current observed mode: {currentLabel}.</Typography>
      </DoubleConfirmDialog>
    </>
  );
}
