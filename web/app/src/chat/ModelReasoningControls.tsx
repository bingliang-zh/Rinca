import MenuItem from '@mui/material/MenuItem';
import { SquareSelect } from '@hub/shared';
import { useT } from '../i18n/i18n';

export interface ModelControlOption {
  key: string;
  label: string;
  reasoningOptions?: string[];
}

export interface ModelEndpointControl {
  value: string;
  options: Array<{ value: string; label: string }>;
  disabled: boolean;
  onChange: (value: string) => void;
}

export function ModelReasoningControls({
  idPrefix,
  models,
  modelKey,
  onModelChange,
  reasoningOptions,
  reasoningUnavailable,
  reasoningValue,
  onReasoningChange,
  disabled = false,
  reasoningDisabled = false,
  modelClassName,
  reasoningClassName,
  endpoint,
}: {
  idPrefix: string;
  models: ModelControlOption[];
  modelKey: string;
  onModelChange: (key: string) => void;
  reasoningOptions: string[];
  /** Declared tiers this surface cannot honour: shown, not selectable. */
  reasoningUnavailable?: { values: string[]; reason: string };
  reasoningValue: string;
  onReasoningChange: (value: string) => void;
  disabled?: boolean;
  reasoningDisabled?: boolean;
  modelClassName?: string;
  reasoningClassName?: string;
  endpoint?: ModelEndpointControl;
}) {
  const t = useT();
  const modelId = `${idPrefix}-model`;
  const endpointId = `${idPrefix}-api`;
  const reasoningId = `${idPrefix}-reasoning`;
  return <>
    <div className="chat-opt">
      <span className="chat-opt-caption" id={modelId}>{t('chat.field.providerModel')}</span>
      <SquareSelect className={modelClassName} labelId={modelId} value={models.some(model => model.key === modelKey) ? modelKey : ''}
        disabled={disabled || models.length === 0} onChange={onModelChange}>
        {models.map(model => <MenuItem key={model.key} value={model.key}>{model.label}</MenuItem>)}
      </SquareSelect>
    </div>
    {endpoint && <div className="chat-opt">
      <span className="chat-opt-caption" id={endpointId}>{t('chat.field.api')}</span>
      <SquareSelect labelId={endpointId} value={endpoint.value}
        disabled={disabled || endpoint.disabled} onChange={endpoint.onChange}>
        {endpoint.options.map(option => <MenuItem key={option.value} value={option.value}>{option.label}</MenuItem>)}
      </SquareSelect>
    </div>}
    <div className="chat-opt">
      <span className="chat-opt-caption" id={reasoningId}>{t('chat.field.reasoning')}</span>
      <SquareSelect className={reasoningClassName} labelId={reasoningId} value={reasoningValue}
        disabled={disabled || reasoningDisabled}
        onChange={next => { if (!reasoningUnavailable?.values.includes(next)) onReasoningChange(next); }}>
        {reasoningOptions.map(option => <MenuItem key={option} value={option}>{option}</MenuItem>)}
        {/* A tier the surface cannot honour stays listed so the menu is not
            silently shorter, and says why on hover. aria-disabled rather than
            disabled: a disabled MUI item ignores pointer events, so the reason
            could never be read. The change handler below refuses the pick. */}
        {reasoningUnavailable?.values.map(option => <MenuItem key={option} value={option}
          aria-label={option} aria-disabled="true" data-tooltip={reasoningUnavailable.reason}
          className="reasoning-unavailable">{option}</MenuItem>)}
      </SquareSelect>
    </div>
  </>;
}
