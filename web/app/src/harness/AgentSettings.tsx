import historyText from '../HistoryTypography.module.css';
import styles from './AgentSettings.module.css';
import { useEffect, useState } from 'react';
import MenuItem from '@mui/material/MenuItem';
import { Button, SquareSelect, SquareTextField } from '@hub/shared';
import { useT } from '../i18n/i18n';
import type { AgentSettings } from './api';
import { AgentToggle } from './AgentToggle';

export function AgentSettingsForm({ value, busy, onSave }: { value: AgentSettings; busy: boolean; onSave: (value: AgentSettings) => void }) {
  const t = useT(); const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const boolean = (group: 'compaction' | 'retry' | 'images', key: string, label: string) => {
    const values = draft[group] as unknown as Record<string, boolean>;
    return <div key={key} className={`${styles.option} chat-opt`}><span className={`${styles.caption} chat-opt-caption`}>{t(label)}</span>
      <span className={`${styles.switch} chat-opt-switch`}><AgentToggle label={t(label)} checked={values[key]} disabled={busy}
        onToggle={checked => setDraft({ ...draft, [group]: { ...draft[group], [key]: checked } })} /></span></div>;
  };
  const number = (group: 'compaction' | 'retry', key: string, label: string) => {
    const values = draft[group] as unknown as Record<string, number>;
    const min = key === 'maxRetries' ? 0 : key === 'thresholdTokens' ? draft.compaction.keepRecentTokens + 1 : 1;
    const max = key === 'keepRecentTokens' ? draft.compaction.thresholdTokens - 1 : undefined;
    return <label key={key} className={`${styles.option} chat-opt`}><span className={`${styles.caption} chat-opt-caption`}>{t(label)}</span>
      <SquareTextField type="number" value={values[key]} disabled={busy} required
        inputProps={{ 'aria-label': t(label), min, max, step: 1 }}
        onChange={e => setDraft({ ...draft, [group]: { ...draft[group], [key]: Number(e.target.value) } })} /></label>;
  };
  const compaction = [boolean('compaction', 'enabled', 'agent.autoCompaction'), number('compaction', 'thresholdTokens', 'agent.thresholdTokens'), number('compaction', 'keepRecentTokens', 'agent.keepRecentTokens')];
  const retries = [boolean('retry', 'enabled', 'agent.retry'), number('retry', 'maxRetries', 'agent.maxRetries'), number('retry', 'baseDelayMs', 'agent.baseDelay')];
  const images = [boolean('images', 'autoResize', 'agent.autoResize'), boolean('images', 'blockImages', 'agent.blockImages')];
  const deliveryKeys = ['steeringMode', 'followUpMode'] as const;
  return <form className="agent-settings" onSubmit={e => { e.preventDefault(); onSave(draft); }}>
    <p className={historyText.meta}>{t('agent.settingsHint')}</p>
    <section className="agent-settings-group" aria-labelledby="agent-compaction-heading">
      <h2 className={`${styles.caption} chat-opt-caption`} id="agent-compaction-heading">{t('agent.compaction')}</h2>
      <div className="agent-settings-fields">{compaction}</div>
    </section>
    <section className="agent-settings-group" aria-labelledby="agent-retry-heading">
      <h2 className={`${styles.caption} chat-opt-caption`} id="agent-retry-heading">{t('agent.retryGroup')}</h2>
      <div className="agent-settings-fields">{retries}</div>
    </section>
    <section className="agent-settings-group" aria-labelledby="agent-delivery-heading">
      <h2 className={`${styles.caption} chat-opt-caption`} id="agent-delivery-heading">{t('agent.delivery')}</h2>
      <div className="agent-settings-fields">
      {deliveryKeys.map(key => <div className={`${styles.option} chat-opt`} key={key}>
        <span className={`${styles.caption} chat-opt-caption`} id={`agent-${key}`}>{t(`agent.${key}`)}</span>
        <SquareSelect className="agent-select-delivery" labelId={`agent-${key}`} value={draft[key]}
          disabled={busy} onChange={value => setDraft({ ...draft, [key]: value })}>
          <MenuItem value="all">{t('agent.deliveryAll')}</MenuItem>
          <MenuItem value="one-at-a-time">{t('agent.deliveryOne')}</MenuItem>
        </SquareSelect>
      </div>)}
      </div>
    </section>
    <section className="agent-settings-group" aria-labelledby="agent-images-heading">
      <h2 className={`${styles.caption} chat-opt-caption`} id="agent-images-heading">{t('agent.images')}</h2>
      <div className="agent-settings-fields">{images}</div>
    </section>
    <Button type="submit" variant="primary" disabled={busy}>{t('common.save')}</Button>
  </form>;
}
