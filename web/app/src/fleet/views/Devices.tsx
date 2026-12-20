import controlStyles from '../styles/theme.module.css';
import { useContext, useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n/i18n';
import { Button } from '@hub/shared';
import deviceStyles from '../styles/devices.module.css';
import shellStyles from '../styles/shell.module.css';
import usePreviewDevices from '../usePreviewDevices';
import DeviceCard from './DeviceCard';
import PaneTitle from './PaneTitle';
import ConnectDialog from './ConnectDialog';
import { useSessions } from '../sessions';
import { DeviceSort } from '../DeviceSort';
import { FleetConnectionLost } from '../FleetStatusOverlay';
import type { PanePrepare } from '../types';

export default function DevicesView({ embedded = false, paneId, preparing = {} }: { embedded?: boolean; paneId?: string; preparing?: Record<string, PanePrepare> }) {
  const t = useT(), [connecting, setConnecting] = useState(false), list = useRef(null);
  const connectionLost = useContext(FleetConnectionLost);
  useEffect(() => { if (connectionLost) setConnecting(false); }, [connectionLost]);
  const { devices, error, rename, disconnect, order } = usePreviewDevices();
  const { runtime, selectRuntime, startSession } = useSessions();
  const prepare = paneId ? preparing[paneId] : undefined;
  return <div data-device-view className={`${deviceStyles.devices} ${embedded ? '' : deviceStyles.standalone}`}>
    {!embedded && devices?.length !== 0 && <header data-pane-header className={shellStyles.hd}><PaneTitle view="devices" /></header>}
    <div data-device-body data-empty-state={devices?.length === 0 ? "" : undefined} className={`${deviceStyles.body} ${devices?.length === 0 ? deviceStyles.deviceEmptyState : ''}`}>
      {devices?.length === 0 && <p className={deviceStyles.deviceEmpty}>{t('fleet.no_devices_yet_connect_a_device_to_get_started')}</p>}
      {order?.error && <p role="alert">{t('fleet.device_order_error')} <button onClick={order.retry} className={controlStyles.controlButton}>{t('fleet.retry')}</button></p>}
      <div data-device-list className={deviceStyles.deviceList} ref={list} tabIndex={-1}>
        <DeviceSort devices={devices ?? []} order={order}>
        {devices?.map(device => <DeviceCard key={device.id} device={device} rename={rename}
          starting={!!prepare} sortDisabled={!order?.ready}
          disconnect={async (id: string) => { await disconnect(id); if (runtime === id) selectRuntime(''); }}
          startSession={(id: string) => startSession(id, paneId ?? '')} />)}
      </DeviceSort>
        <Button data-device-connect data-connect-compact={devices?.length !== 0 ? '' : undefined} variant={devices?.length === 0 ? 'primary' : 'secondary'} size="sm" onClick={() => setConnecting(true)}>{t('fleet.connect')}</Button>
      </div>
      {devices === null && !error && <p className={deviceStyles.deviceEmpty}>{t('fleet.checking_devices')}</p>}
      {error && <p role="alert">{t(error)}</p>}
    </div>
    {connecting && !connectionLost && <ConnectDialog close={() => setConnecting(false)} />}
  </div>;
}
