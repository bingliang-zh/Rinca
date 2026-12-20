import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { TooltipLayer } from '@hub/shared';
import { App } from './App';
import sharedStyles from '@hub/shared/styles.module.css';
import adminStyles from './index.module.css';
import './favicon';

function AdminRoot() {
  return (
    <div className={`${sharedStyles.root} ${adminStyles.root}`}>
      <TooltipLayer />
      <App />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AdminRoot />
  </StrictMode>,
);
