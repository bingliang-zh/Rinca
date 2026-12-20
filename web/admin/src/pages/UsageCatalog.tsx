import { useEffect, useState } from 'react';
import adminUI from '../adminUI.module.css';
import {
  PageBody,
  SquareTabs,
  UsageView,
  USAGE_STRINGS,
  formatLocalDateTime24,
} from '@hub/shared';
import { api } from '../api';
import { useApiKeyNameVisibility } from '../apiKeyNameVisibility';
import { LLM_SPEC, usageLoaders } from '../usageModel';
import { ReadIndicator, readFailed, readSucceeded, type ReadState } from '../components/common/ReadIndicator';

export function UsageCatalog() {
  const { displayName } = useApiKeyNameVisibility();
  const [keys, setKeys] = useState<Array<{ id: string; name: string }>>([]);
  const [keyState, setKeyState] = useState<ReadState>({});
  useEffect(() => {
    let active = true;
    void api.listKeys().then(rows => {
      if (active) { setKeys(rows); setKeyState(readSucceeded()); }
    }).catch(error => { if (active) setKeyState(previous => readFailed(previous, error)); });
    return () => { active = false; };
  }, []);
  return <>
    <SquareTabs idPrefix="usage" tabs={[{ value: 'llm', label: 'LLM' }]} value="llm" onChange={() => {}} ariaLabel="Usage categories" />
    <PageBody isDocument={false}>
      <div className={`${adminUI.sectionHeaderBase} ${adminUI.sectionHeader}`}><div><h2>LLM usage</h2><p className={adminUI.sectionCaption}>Token totals, daily usage, and request performance for LLM providers.</p></div>
        {keyState.error && <ReadIndicator state={keyState} label="Usage key selector" />}</div>
      <UsageView surface="llm" surfaceSpec={LLM_SPEC} loaders={usageLoaders}
        keys={keys.map(key => ({ id: key.id, label: displayName(key.name) }))}
        strings={USAGE_STRINGS} formatDateTime={formatLocalDateTime24} formatDay={date => date.slice(5)}
        storagePrefix="ai-proxy-hub.admin.usage" defaultDays={30} />
    </PageBody>
  </>;
}
