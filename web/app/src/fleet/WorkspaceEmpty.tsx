import { Button } from '@hub/shared';
import { useT } from '../i18n/i18n';
import styles from './styles/workspaces.module.css';

export function WorkspaceEmpty({ onCreate }: { onCreate: () => void }) {
  const t = useT();
  return <div className={styles.emptyState} data-workspace-empty="">
    <p className={styles.emptyText}>{t('fleet.workspace_empty')}</p>
    <Button variant="primary" onClick={onCreate}>
      {t('fleet.workspace_create_first')}
    </Button>
  </div>;
}
