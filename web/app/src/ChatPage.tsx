import {
  PageBody,
  SquareTabs,
} from '@hub/shared';
import { useLocation, useNavigate } from 'react-router-dom';
import { ChatTab } from './ChatTab';
import { ChatHistoryPanel } from './ChatHistoryPanel';
import { useT } from './i18n/i18n';

type SubTab = 'chat' | 'history';

export function ChatPage({ token }: { token: string }) {
  const t = useT();
  const location = useLocation();
  const navigate = useNavigate();
  // The tab lives in the URL so history and reloads keep it.
  const tab: SubTab = location.pathname === '/chat/history' ? 'history' : 'chat';

  return (
    <>
      <SquareTabs
        idPrefix="chat"
        tabs={[
          { value: 'chat', label: t('tab.chat') },
          { value: 'history', label: t('tab.history') },
        ]}
        value={tab}
        onChange={(next) => navigate(next === 'history' ? '/chat/history' : '/chat')}
        ariaLabel={t('tab.a11y.chat')}
      />

      <PageBody isDocument={false}>
        {tab === 'chat' && <ChatTab token={token} />}
        {tab === 'history' && <ChatHistoryPanel onLoad={() => navigate('/chat')} />}
      </PageBody>
    </>
  );
}
