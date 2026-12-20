import {
  PageBody,
  SquareTabs,
} from '@hub/shared';
import { Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { LLMCatalog } from './LLMCatalog';
import { ServiceCatalog } from './ServiceCatalog';
import styles from './ProvidersCatalog.module.css';

export function ProvidersCatalog() {
  const location = useLocation();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  if (params.has('tab')) {
    const canonicalParams = new URLSearchParams(params);
    const legacyTab = canonicalParams.get('tab');
    canonicalParams.delete('tab');
    const search = canonicalParams.toString();
    return <Navigate to={{
      pathname: legacyTab === 'extra' ? '/providers/extra' : '/providers',
      search: search ? `?${search}` : '',
    }} replace />;
  }
  const tab = location.pathname.replace(/\/$/, '').endsWith('/extra') ? 'extra' : 'llm';
  const setTab = (value: string) => navigate(value === 'extra' ? '/providers/extra' : '/providers');
  return <>
    <SquareTabs idPrefix="providers" tabs={[{ value: 'llm', label: 'LLM' }, { value: 'extra', label: 'Extra' }]}
      value={tab} onChange={setTab} ariaLabel="Provider categories" />
    <PageBody isDocument={false}>
      <div className={styles.pane} hidden={tab !== 'llm'}><LLMCatalog active={tab === 'llm'} /></div>
      <div className={styles.pane} hidden={tab !== 'extra'}><ServiceCatalog active={tab === 'extra'} /></div>
    </PageBody>
  </>;
}
