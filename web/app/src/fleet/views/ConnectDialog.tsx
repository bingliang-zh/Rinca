import { useEffect, useState } from 'react';
import { Modal, Button, TextCopy } from '@hub/shared';
import { useT } from '../../i18n/i18n';
import { postJSON } from '../api';
import styles from '../styles/devices.module.css';

// The dialog mints a one-time enrollment token (spec 63) and embeds it in the
// connector URL, so the device never types a credential: the Hub serves the
// script with the token already filled in. When minting fails (quota, offline)
// the command still works — the connector prompts for the token instead.
export default function ConnectDialog({ close, origin = window.location.origin, mode = 'enroll' }: {
  close: () => void; origin?: string; mode?: 'enroll' | 'upgrade';
}) {
  const t = useT(), [platform, setPlatform] = useState('unix');
  const [token, setToken] = useState('');
  const windows = platform === 'windows';
  useEffect(() => {
    if (mode !== 'enroll') return;
    let live = true;
    void postJSON<{ token: string }>('/api/fleet/enrollments', {})
      .then(created => { if (live) setToken(created.token); })
      .catch(() => { if (live) setToken(''); });
    return () => { live = false; };
  }, [mode]);
  const connector = (script: string) => `${origin}/${script}${mode === 'enroll' && token ? `?token=${encodeURIComponent(token)}` : ''}`;
  // Windows has no hub-fleet-gateway CLI; its Gateway-only update path is re-running
  // the Hub's connector, which drives the same packaged updater as every platform.
  const command = mode === 'upgrade'
    ? windows ? `irm '${connector('connect.ps1')}' | iex` : `~/.hub-fleet-gateway/hub-fleet-gateway upgrade --origin ${origin}`
    : windows ? `irm '${connector('connect.ps1')}' | iex` : `curl -fsSL '${connector('connect.sh')}' | bash`;
  return <Modal open onClose={close} title={t(mode === 'upgrade' ? 'fleet.upgrade_gateway' : 'fleet.enroll_a_device')}>
    <div className={styles.connectPlatforms} role="group" aria-label={t('fleet.device_operating_system')}>
      {[['unix', 'macOS / Linux'], ['windows', 'Windows']].map(([value, label]) =>
        <Button key={value} aria-pressed={platform === value} variant={platform === value ? 'secondary' : 'ghost'} size="sm"
          onClick={() => setPlatform(value)}>{label}</Button>)}
    </div>
    <p className={styles.modalText}>{t(mode === 'upgrade' ? 'fleet.upgrade_instructions' : 'fleet.enroll_instructions')}</p>
    <TextCopy text={command} labels={{ field: t(mode === 'upgrade' ? 'fleet.gateway_upgrade_command' : 'fleet.enrollment_command'), copy: t('fleet.copy'),
      copyAction: t('fleet.copy_command'), copied: t('fleet.copied'), failed: t('fleet.select_and_copy_the_command_manually') }} />
  </Modal>;
}
