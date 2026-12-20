import {
  PageBody,
} from '@hub/shared';
import metadata from '../../../app-metadata.json';
import { useT } from './i18n/i18n';
import styles from './ChangelogPage.module.css';

export function ChangelogPage() {
  const t = useT();
  return (
    <PageBody isDocument={true} className="changelog-page">
      <header className={styles.header}>
        <div>
          <h2>{t('page.changelog.title')}</h2>
          <p>{t('page.changelog.currentVersion')} {metadata.version}</p>
        </div>
      </header>

      <div className={styles.list}>
        {metadata.changelog.map((entry) => (
          <article className={styles.entry} key={`${entry.version}-${entry.date}`}>
            <div className={styles.entryHead}>
              <span className={styles.version}>v{entry.version}</span>
              <time dateTime={entry.date}>{entry.date}</time>
            </div>
            <code>{entry.title}</code>
            <ul>
              {entry.changes.map((change) => (
                <li key={change}>{change}</li>
              ))}
            </ul>
          </article>
        ))}
      </div>
    </PageBody>
  );
}
