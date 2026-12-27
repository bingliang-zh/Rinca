import { useState } from 'react';
import { Modal, Button, TextCopy } from '@hub/shared';
import { useT } from '../../i18n/i18n';
import { postJSON } from '../api';
import { connectCommand } from '../connectCommand';
import styles from '../styles/devices.module.css';

export default function ConnectDialog({ close, origin = window.location.origin, mode = 'enroll' }: {
  close: () => void; origin?: string; mode?: 'enroll' | 'upgrade';
}) {
  const t = useT(), [platform, setPlatform] = useState('unix');
  const [token, setToken] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const windows = platform === 'windows';
  const upgrade = mode === 'upgrade';

  async function createToken() {
    setCreating(true);
    setError('');
    try {
      const created = await postJSON<{ token: string }>('/api/fleet/enrollments', {});
      if (typeof created.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(created.token)) {
        throw new Error('Invalid enrollment token');
      }
      setToken(created.token);
    } catch (e) {
      setError(e instanceof Error && 'status' in e && e.status === 409 ? 'fleet.token_quota' : 'fleet.token_failed');
    } finally {
      setCreating(false);
    }
  }

  const command = upgrade
    ? windows ? `& "$HOME\\.hub-fleet-gateway\\bin\\hub-fleet-gateway-windows-amd64.exe" upgrade --origin '${origin}'`
      : `hub-fleet-gateway upgrade --origin '${origin}'`
    : token && connectCommand(origin, token, windows);
  return <Modal open onClose={close} title={t(upgrade ? 'fleet.upgrade_gateway' : 'fleet.enroll_a_device')}>
    {!upgrade && <>
      <p className={styles.modalText}>{t('fleet.token_instructions')}</p>
      <Button disabled={creating} onClick={createToken}>{t('fleet.create_token')}</Button>
      {error && <p role="alert">{t(error)}</p>}
    </>}
    {command && <>
      {!upgrade && <p className={styles.modalText}>{t('fleet.enroll_instructions')}</p>}
      <div className={styles.connectPlatforms} role="group" aria-label={t('fleet.device_operating_system')}>
        {[['unix', 'macOS / Linux'], ['windows', 'Windows']].map(([value, label]) =>
          <Button key={value} aria-pressed={platform === value} variant={platform === value ? 'secondary' : 'ghost'} size="sm"
            onClick={() => setPlatform(value)}>{label}</Button>)}
      </div>
      {upgrade && <p className={styles.modalText}>{t('fleet.upgrade_instructions')}</p>}
      <TextCopy text={command} labels={{ field: t(upgrade ? 'fleet.gateway_upgrade_command' : 'fleet.enrollment_command'), copy: t('fleet.copy'),
        copyAction: t('fleet.copy_command'), copied: t('fleet.copied'), failed: t('fleet.select_and_copy_the_command_manually') }} />
    </>}
  </Modal>;
}
