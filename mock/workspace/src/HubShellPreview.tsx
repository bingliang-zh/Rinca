import { MemoryRouter, Navigate, Route, Routes } from 'react-router-dom';
import { Layout } from '../../../web/app/src/Layout';
import { FleetPage } from '../../../web/app/src/FleetPage';

// Render production chrome and the actual workspace page, not a shell copy.
export default function HubShellPreview({ token, width, height, entry = '/workspace' }: { token: string, width: number, height: number, entry?: string }) {
  return <div className="hub-shell-preview" style={{ width, height, maxWidth: '100%' }}>
    <style>{'.hub-shell-preview > [data-layout], .hub-shell-preview [data-sidebar] { height:100%; }'}</style>
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route element={<Layout token={token} onLogout={() => {}} />}>
          {/* The app titles the topbar from the route, so the real workspace path is
              routed as well and a story can show the header the way it ships. */}
          <Route path="/workspace" element={<FleetPage token={token} />} />
          <Route path="/fleet" element={<FleetPage token={token} />} />
          <Route path="*" element={<Navigate to="/workspace" replace />} />
        </Route>
      </Routes>
    </MemoryRouter>
  </div>;
}
