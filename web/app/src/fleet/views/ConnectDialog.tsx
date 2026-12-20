import { useState } from 'react';
import { Modal, Button, TextCopy } from '@hub/shared';
import { useT } from '../../i18n/i18n';
import styles from '../styles/devices.module.css';

export default function ConnectDialog({ close, origin = window.location.origin, mode = 'connect' }: {
  close: () => void; origin?: string; mode?: 'connect' | 'upgrade';
}) {
  const t = useT(), [platform, setPlatform] = useState('unix');
  const windows = platform === 'windows';
  // Windows has no hub-fleet-gateway CLI; its Gateway-only update path is re-running
  // the Hub's connector, which drives the same packaged updater as every platform.
  const command = mode === 'upgrade'
    ? windows ? `irm '${origin}/connect.ps1' | iex` : `~/.hub-fleet-gateway/hub-fleet-gateway upgrade --origin ${origin}`
    : windows ? `irm '${origin}/connect.ps1' | iex` : `curl -fsSL '${origin}/connect.sh' | bash`;
  return <Modal open onClose={close} title={t(mode === 'upgrade' ? 'fleet.upgrade_gateway' : 'fleet.connect_a_device')}>
    <div className={styles.connectPlatforms} role="group" aria-label={t('fleet.device_operating_system')}>
      {[['unix', 'macOS / Linux'], ['windows', 'Windows']].map(([value, label]) =>
        <Button key={value} aria-pressed={platform === value} variant={platform === value ? 'secondary' : 'ghost'} size="sm"
          onClick={() => setPlatform(value)}>{label}</Button>)}
    </div>
    <p className={styles.modalText}>{t(mode === 'upgrade' ? 'fleet.upgrade_instructions' : 'fleet.connect_instructions')}</p>
    <TextCopy text={command} labels={{ field: t('fleet.connection_command'), copy: t('fleet.copy'),
      copyAction: t('fleet.copy_command'), copied: t('fleet.copied'), failed: t('fleet.select_and_copy_the_command_manually') }} />
  </Modal>;
}
