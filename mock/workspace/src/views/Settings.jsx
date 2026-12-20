import { useState } from 'react';
import { ThemeSelect } from '../Theme.jsx';

const INITIAL = [
  { id: 'riko', url: 'http://172.17.0.1:14318', online: true, seen: '2s ago' },
  { id: 'spark', url: 'http://172.17.0.1:14319', online: true, seen: '8s ago' },
  { id: 'old-mini', url: 'http://192.168.1.42:4318', online: false, seen: '3d ago' },
];

export default function SettingsView() {
  const [devices, setDevices] = useState(INITIAL);
  const [modal, setModal] = useState(false);
  const [form, setForm] = useState({ name: '', url: '' });

  const register = () => {
    if (!form.name.trim() || !form.url.trim()) return;
    setDevices(ds => [...ds, { id: form.name.trim(), url: form.url.trim(), online: false, seen: 'never' }]);
    setForm({ name: '', url: '' });
    setModal(false);
  };

  return (
    <div className="settings">
      <div className="settings-heading"><h1>Devices</h1><ThemeSelect /></div>
      {devices.map((d, i) => (
        <div key={i} className={'card' + (d.online ? '' : ' off')}>
          <div className="row">
            <span className={'dot' + (d.online ? '' : ' off')} />
            <span className="name" contentEditable suppressContentEditableWarning spellCheck={false}
              onBlur={e => {
                const v = e.target.textContent.trim();
                if (v) setDevices(ds => ds.map((x, j) => j === i ? { ...x, id: v } : x));
                else e.target.textContent = d.id;
              }}>{d.id}</span>
            <div className="actions">
              <button onClick={() => setDevices(ds => ds.map((x, j) => j === i ? { ...x, online: !x.online } : x))}>
                {d.online ? 'Disconnect' : 'Connect'}
              </button>
            </div>
          </div>
          <div className="url">{d.url}</div>
          <div className="seen">{d.online ? 'online · last seen ' : 'offline · last seen '}{d.seen}</div>
        </div>
      ))}
      <div className="row">
        <button className="primary" aria-label="Open device dialog" onClick={() => setModal(true)}>+ Connect device</button>
      </div>
      {modal && (
        <div className="modal" onClick={() => setModal(false)}>
          <div className="box" role="dialog" aria-label="Connect a device" onClick={e => e.stopPropagation()}>
            <header><h2>Connect a device</h2><button aria-label="Close device dialog" onClick={() => setModal(false)}>×</button></header>
            <div className="dialog-body">
              <label>Device name<input value={form.name} placeholder="riko"
                onChange={e => setForm(f => ({ ...f, name: e.target.value }))} /></label>
              <label>Reachable URL<input value={form.url} placeholder="http://172.17.0.1:14318"
                onChange={e => setForm(f => ({ ...f, url: e.target.value }))} /></label>
              <div className="row2">
                <button onClick={() => setModal(false)}>Cancel</button>
                <button className="primary" onClick={register}>Register</button>
              </div>
              <div className="setup-help">
                <p>Or run the setup script on the device and enter your API key when prompted:</p>
                <code>curl -fsSL https://ai.example.invalid/setup.sh | bash -s -- --hub https://ai.example.invalid --name riko</code>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
