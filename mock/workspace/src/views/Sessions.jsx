import { useState } from 'react';
import { SESSIONS, DEVICES } from '../data';

const ALL_TAGS = ['fav', 'infra'];

export default function SessionsView({ openSession }) {
  const [devFilter, setDevFilter] = useState('all');
  const [tagFilter, setTagFilter] = useState(null);
  const [drawer, setDrawer] = useState(false);
  const [favs, setFavs] = useState(() => Object.fromEntries(SESSIONS.map(s => [s.id, s.tags.includes('fav')])));

  const rows = SESSIONS.filter(s =>
    (devFilter === 'all' || s.device === devFilter) && (!tagFilter || (tagFilter === 'fav' ? favs[s.id] : s.tags.includes(tagFilter))));

  const devEl = (id, label, online = true) => (
    <div key={id} className={'dev' + (devFilter === id ? ' active' : '')} onClick={() => setDevFilter(id)}>
      <span className={'dot' + (online ? '' : ' off')} style={id === 'all' ? { background: 'var(--dim)' } : null} />
      {label ?? id}
    </div>
  );

  return (
    <div className="ss">
      <div className="rail">
        <div className="title">Devices</div>
        {devEl('all', 'All devices')}
        {DEVICES.map(d => devEl(d))}
      </div>
      <select className="device-select" aria-label="Filter device" value={devFilter} onChange={e => setDevFilter(e.target.value)}>
        <option value="all">All devices</option>{DEVICES.map(d => <option key={d}>{d}</option>)}
      </select>
      <main>
        <div className="top">
          <h1>Sessions</h1>
          <div className="tagfilter">
            {ALL_TAGS.map(t => (
              <span key={t} className={'chip' + (tagFilter === t ? ' active' : '')}
                onClick={() => setTagFilter(tagFilter === t ? null : t)}>#{t}</span>
            ))}
          </div>
          <button className="chip" aria-label="Open filters" onClick={() => setDrawer(true)}>☰</button>
        </div>
        <div className="list">
          {rows.map(s => (
            <div key={s.id} className="srow" onClick={() => openSession(s.id)}>
              <span className={'star' + (favs[s.id] ? ' on' : '')} onClick={e => {
                e.stopPropagation();
                setFavs(f => ({ ...f, [s.id]: !f[s.id] }));
              }}>★</span>
              <span className="t">{s.title}</span>
              <span className="tags" style={{ display: 'flex', gap: 4 }}>
                {s.tags.filter(t => t !== 'fav').map(t => <span key={t} className="tag">{t}</span>)}
              </span>
              <span className={'st ' + s.status}>{s.status}</span>
            </div>
          ))}
        </div>
      </main>
      {drawer && <div className="drawer-backdrop" onClick={() => setDrawer(false)}>
        <div className="drawer open" role="dialog" aria-label="Filters and devices" onClick={e => e.stopPropagation()}>
          <header><button aria-label="Close filters" onClick={() => setDrawer(false)}>×</button></header>
          <div className="drawer-content">
          <h2 style={{ fontSize: 13, marginBottom: 10 }}>Filters & devices</h2>
          {ALL_TAGS.map(t => <button key={t} className={'chip' + (tagFilter === t ? ' active' : '')}
            onClick={() => setTagFilter(tagFilter === t ? null : t)}>#{t}</button>)}
          {['all', ...DEVICES].map(d => (
            <div key={d} className={'dev' + (devFilter === d ? ' active' : '')}
              onClick={() => { setDevFilter(d); setDrawer(false); }}>{d}</div>
          ))}
          </div>
        </div>
      </div>}
    </div>
  );
}
