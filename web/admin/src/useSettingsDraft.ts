import { useCallback, useRef, useState } from 'react';
import { applySettingsPatch, diffSettings, isSettingsPatchEmpty, type DeepPartial } from '../../../server/src/settingsPatch';
import { useUnsavedChanges } from './unsavedChanges';

export function useSettingsDraft<T extends object>(initial: T) {
  const [saved, setSaved] = useState(initial);
  const empty = () => ({} as DeepPartial<T>);
  const [changedSettings, setChanged] = useState<DeepPartial<T>>(empty);
  const latest = useRef({ saved, changedSettings });
  latest.current = { saved, changedSettings };
  const dirty = !isSettingsPatchEmpty(changedSettings);
  useUnsavedChanges(dirty);
  const update = useCallback((edit: (current: T) => T) => {
    setChanged(previous => diffSettings(latest.current.saved, edit(applySettingsPatch(latest.current.saved, previous))));
  }, []);
  const reset = useCallback((next: T) => { setSaved(next); setChanged(empty()); latest.current = { saved: next, changedSettings: empty() }; }, []);
  const acknowledge = useCallback((submitted: DeepPartial<T>, nextSaved?: T) => {
    const before = latest.current;
    const submittedBaseline = applySettingsPatch(before.saved, submitted);
    const current = applySettingsPatch(before.saved, before.changedSettings);
    const remaining = diffSettings(submittedBaseline, current);
    const next = nextSaved ?? submittedBaseline;
    setSaved(next);
    setChanged(remaining);
    latest.current = { saved: next, changedSettings: remaining };
  }, []);
  return { saved, changedSettings, current: applySettingsPatch(saved, changedSettings), dirty, update, reset, acknowledge };
}
