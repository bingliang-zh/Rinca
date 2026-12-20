import controlStyles from '../styles/theme.module.css';
import { Modal, Button } from '@hub/shared';
import { useT } from '../../i18n/i18n';
import styles from '../styles/devices.module.css';
import sharedStyles from '../styles/shared.module.css';
import { useContext, useEffect, useRef, useState, type FocusEvent } from 'react';
import type { Device } from '../types';
import { useSortableDevice } from '../DeviceSort';
import { FleetConnectionLost } from '../FleetStatusOverlay';
import DragIcon from '../DragIcon';
import ConnectDialog from './ConnectDialog';

type DeviceCardProps = {
  device: Device;
  rename: (id: string, name: string) => Promise<void>;
  unenroll: (id: string) => Promise<void>;
  startSession?: (id: string) => Promise<void>;
  starting?: boolean;
  sortDisabled?: boolean;
};

export default function DeviceCard({ device, rename, unenroll, startSession, starting, sortDisabled }: DeviceCardProps) {
  const t = useT(), sort = useSortableDevice(device.id, sortDisabled);
  const connectionLost = useContext(FleetConnectionLost);
  const [editing, setEditing] = useState(false), [confirming, setConfirming] = useState(false), [upgrading, setUpgrading] = useState(false);
  const [name, setName] = useState(device.name), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const pending = useRef(false), renameTrigger = useRef<HTMLButtonElement | null>(null), skipBlur = useRef(false), focusName = useRef(false);
  useEffect(() => { if (connectionLost) setConfirming(false); }, [connectionLost]);
  useEffect(() => {
    if (!editing && !busy && focusName.current) { focusName.current = false; renameTrigger.current?.focus(); }
  }, [editing, busy]);
  const stopEdit = (focus: boolean) => { skipBlur.current = true; focusName.current = focus; setEditing(false); };
  const cancelUnenroll = () => { if (!pending.current) { setConfirming(false); setError(''); } };
  const save = async (action: () => Promise<unknown>, done: () => void) => {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError('');
    try { await action(); done(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { pending.current = false; setBusy(false); }
  };
  const saveName = (focus = false) => {
    if (connectionLost || skipBlur.current || pending.current) return;
    stopEdit(focus); setError('');
    if (name.trim() && name.trim() !== device.name) void save(() => rename(device.id, name.trim()), () => {});
  };
  return <article ref={sort.rowRef} className={styles.deviceRow} {...sort.rowProps}>
    <div className={styles.deviceTitle}>
      <button ref={sort.handleRef} className={[controlStyles.controlButton, (sharedStyles.deviceSortHandle)].filter(Boolean).join(' ')} type="button" disabled={sortDisabled} {...sort.handleProps}><DragIcon /></button>
      {editing ? <input className={[controlStyles.controlField, (`${styles.deviceNameEdit} ${styles.deviceNameInput}`)].filter(Boolean).join(' ')} autoFocus aria-label={t('fleet.device_name')} maxLength={120} value={name}
          onFocus={(e: FocusEvent<HTMLInputElement>) => e.currentTarget.select()} onChange={e => setName(e.target.value)} onBlur={() => saveName()}
          onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); saveName(true); } if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setError(''); stopEdit(true); } }} />
       : <button data-device-rename ref={renameTrigger} className={[controlStyles.controlButton, (`${styles.deviceName} ${styles.deviceNameEdit}`)].filter(Boolean).join(' ')} disabled={busy || device.managed}
        data-tip={device.name} aria-label={t('fleet.rename_name', { name: device.name })} onClick={() => {
          skipBlur.current = false; setName(device.name); setError(''); setEditing(true);
        }}>{device.name}</button>}
    </div>
    <div className={styles.deviceMeta}>{device.gatewayUpgradable && <button type="button" data-gateway-upgradable className={styles.deviceUpgradable} aria-label={t('fleet.gateway_upgradable')}
        onClick={() => setUpgrading(true)}>
        <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M6 1.2 11 10.4H1Z" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round"/><path d="M6 4.6v2.8" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round"/><circle cx="6" cy="9.1" r="0.7" fill="currentColor"/></svg>
        {t('fleet.gateway_upgradable')}
      </button>}
      <span>{device.platform}</span>
      <span data-device-status className={device.removing ? sharedStyles.deviceOffline : device.online ? sharedStyles.deviceOnline : sharedStyles.deviceOffline}>{device.removing ? t('fleet.removing') : device.online ? t('fleet.online') : t('fleet.offline')}</span>
      {!device.managed && !device.removing && <button className={[controlStyles.controlButton, (styles.deviceDisconnect)].filter(Boolean).join(' ')} disabled={editing || busy} aria-label={t('fleet.unenroll_name', { name: device.name })}
        onClick={() => { setError(''); setConfirming(true); }}>{t('fleet.unenroll')}</button>}
      {startSession && <Button data-device-new-session variant="secondary" size="xs"
        disabled={!device.online || busy || starting}
        onClick={() => {
          setError('');
          void startSession(device.id).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
        }}>
        {t('fleet.new_session_on_device')}</Button>}
    </div>
    {error && !confirming && <p role="alert">{error.startsWith('fleet.') ? t(error) : error}</p>}
    {upgrading && <ConnectDialog mode="upgrade" close={() => setUpgrading(false)} />}
    <Modal open={confirming && !connectionLost} onClose={cancelUnenroll} title={t('fleet.unenroll_device_title')}
      actions={<>
        <Button variant="outline" size="sm" disabled={busy} onClick={cancelUnenroll}>{t('fleet.cancel')}</Button>
        <Button variant="danger" size="sm" disabled={busy}
          onClick={() => void save(() => unenroll(device.id), () => setConfirming(false))}>
          {busy ? t('fleet.unenrolling') : t('fleet.unenroll')}</Button>
      </>}>
      <p className={styles.modalStrong}>{device.name}</p>
      <p className={styles.modalText}>{t('fleet.this_removes_the_device_from_your_list')}</p>
      {error && <p role="alert" className={styles.modalError}>{error.startsWith('fleet.') ? t(error) : error}</p>}
    </Modal>
  </article>;
}
