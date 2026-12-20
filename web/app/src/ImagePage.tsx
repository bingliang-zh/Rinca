import { useLocation, useNavigate } from 'react-router-dom';
import {
  PageBody,
  SquareTabs,
} from '@hub/shared';
import { GenerateTab } from './GenerateTab';
import { ImageHistoryPanel } from './ImageHistoryPanel';
import { useGenerate } from './contexts/GenerateContext';
import { useT } from './i18n/i18n';
import type { HistoryEntry } from './imageHistory';

export function ImagePage({ token }: { token: string }) {
  const t = useT();
  const location = useLocation();
  const navigate = useNavigate();
  const tab = location.pathname === '/image/history' ? 'history' : 'image';
  const { historyVersion, setPrefill } = useGenerate();

  function handleReuse(entry: HistoryEntry) {
    setPrefill(entry);
    navigate('/image');
  }

  return (
    <>
      <SquareTabs
        idPrefix="image"
        tabs={[
          { value: 'image', label: t('tab.image') },
          { value: 'history', label: t('tab.history') },
        ]}
        value={tab}
        onChange={(next) => navigate(next === 'history' ? '/image/history' : '/image')}
        ariaLabel={t('tab.a11y.image')}
      />

      <PageBody isDocument={false}>
        {tab === 'image' && <GenerateTab token={token} />}
        {tab === 'history' && (
          <ImageHistoryPanel reloadKey={historyVersion} onReuse={handleReuse} />
        )}
      </PageBody>
    </>
  );
}
