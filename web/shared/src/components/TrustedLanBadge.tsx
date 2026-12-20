import type { ReactNode } from 'react';
import styles from './Layout.module.css';

/**
 * TrustedLanBadge — the `[WARN] AUTH OFF · LAN ONLY` alarm badge shown in the
 * App and Admin top bars while authentication is disabled and only the
 * trusted-LAN identity is active. It carries the hazard-tape treatment
 * (the `data-topbar-mode-tag` hook) defined in shared styles.module.css and stays visible on
 * mobile (the class keeps `display: inline-flex` below 768px).
 *
 * The alarm copy is passed as props: shared never imports the app i18n dict
 * (DESIGN §9), so the App passes its translated strings and the Admin shell
 * carries the fixed English alarm copy directly (DESIGN §10).
 */
export function TrustedLanBadge({ warning, body }: { warning: ReactNode; body: ReactNode }) {
  return (
    <span className={`${styles.topbarTag} ${styles.topbarModeTag}`} data-topbar-mode-tag="">
      <span className={styles.topbarTagGlyph}>{warning}</span>
      {body}
    </span>
  );
}
