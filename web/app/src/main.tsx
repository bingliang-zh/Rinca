import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { TooltipLayer } from '@hub/shared';
import { Root } from './Root';
import './favicon';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <TooltipLayer />
    <Root />
  </StrictMode>,
);
