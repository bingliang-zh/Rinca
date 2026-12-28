import { useLayoutEffect, useState } from 'react';
import { LangProvider } from '../../../web/app/src/i18n/i18n';
import PiComponentDialog from '../../../web/app/src/fleet/views/PiComponentDialog';
import type { PiComponent } from '../../../web/app/src/harness/api';
import { captureInRunner, runnerViewport, settle, underRunner } from './acceptance';

/* Interactive Storybook preview + visual regression for the universal touch
   controls on raw-text Pi components (spec 65). Works identically for any Pi
   command (/model, /thinking, /tree, /settings, custom extensions) without a
   hardware keyboard. */
function TouchDialogPreview({ mode }: { mode: 'generic' | 'search' }) {
  const [index, setIndex] = useState(0);
  const [query, setQuery] = useState('');
  const [revision, setRevision] = useState(1);
  const [lastAction, setLastAction] = useState('none');
  const [coarseReady, setCoarseReady] = useState(false);

  useLayoutEffect(() => {
    const scope = globalThis as { __fleetCoarsePointer?: unknown };
    const previous = scope.__fleetCoarsePointer;
    scope.__fleetCoarsePointer = true;
    setCoarseReady(true);
    return () => { scope.__fleetCoarsePointer = previous; };
  }, []);

  const allItems = mode === 'search'
    ? ['anthropic/claude-sonnet-4-5', 'anthropic/claude-opus-4-1', 'openai/gpt-5', 'google/gemini-2.5-pro']
    : ['off', 'minimal', 'low', 'medium', 'high'];
  const items = mode === 'search' && query
    ? allItems.filter(item => item.toLowerCase().includes(query.toLowerCase()))
    : allItems;
  const clamped = Math.min(index, Math.max(0, items.length - 1));

  const prompt: PiComponent = {
    id: `rev-${revision}`,
    componentId: mode === 'search' ? 'models' : 'thinking',
    kind: 'component',
    title: mode === 'search' ? 'Choose a model' : 'Select thinking level',
    lines: [
      ...(mode === 'search' ? [`> ${query}`] : ['Select thinking level']),
      ...(items.length ? items.map((item, i) => `${i === clamped ? '❯' : ' '} ${item}`) : ['  (no matches)']),
    ],
    ...(mode === 'search' ? { search: { query, canChangeScope: true } } : {}),
  };

  const respond = async (value: string | null) => {
    setLastAction(value === null ? 'Escape' : value);
    if (value === 'key:ArrowDown') setIndex(current => Math.min(items.length - 1, current + 1));
    if (value === 'key:ArrowUp') setIndex(current => Math.max(0, current - 1));
    if (value?.startsWith('query:')) { setQuery(value.slice(6)); setIndex(0); }
    setRevision(current => current + 1);
  };

  return <LangProvider>
    <div style={{ width: 375, maxWidth: '100%', padding: 12, background: 'var(--bg)', color: 'var(--text)' }}>
      <div data-touch-dialog-preview style={{ border: '1px solid var(--border-hi)', background: 'var(--panel)' }}>
        {coarseReady && <PiComponentDialog prompt={prompt} respond={respond} error={false} />}
      </div>
      <div style={{ marginTop: 8, fontFamily: 'var(--mono)', fontSize: 11, color: 'var(--muted)' }}>
        last action: {lastAction}
      </div>
    </div>
  </LangProvider>;
}

export default {
  title: 'Fleet/Touch Dialog Controls',
  component: TouchDialogPreview,
};

export const GenericCommand = {
  args: { mode: 'generic' as const },
  tags: ['test'],
  play: async () => {
    await runnerViewport(420, 480);
    await settle();
    if (underRunner) await captureInRunner('[data-touch-dialog-preview]', 'touch-dialog-generic');
  },
};

export const SearchableCommand = {
  args: { mode: 'search' as const },
  tags: ['test'],
  play: async () => {
    await runnerViewport(420, 480);
    await settle();
    if (underRunner) await captureInRunner('[data-touch-dialog-preview]', 'touch-dialog-search');
  },
};
