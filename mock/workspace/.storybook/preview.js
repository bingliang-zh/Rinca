import { visAnnotations } from 'storybook-addon-vis';
import React, { useEffect } from 'react';
import { applyAppearance, applySavedAccent, loadAppearance } from '../../../web/app/src/theme';
import '../../../web/shared/src/styles.module.css';
import '../../../web/app/src/index.module.css';
import '../../../web/app/src/fleet/styles/theme.module.css';
import '../../../web/app/src/fleet/styles/shell.module.css';
import '../../../web/app/src/fleet/styles/shared.module.css';
import '../../../web/app/src/fleet/styles/board.module.css';
import '../../../web/app/src/fleet/styles/sessions.module.css';
import '../../../web/app/src/fleet/styles/devices.module.css';
import '../../../web/app/src/fleet/styles/chatRich.module.css';
import '../../../web/app/src/fleet/styles/chatTui.module.css';

/* The app shell applies appearance and accent together; a story mounts a page
   or a single component, so the decorator applies both. Without the accent
   every accent-driven outline falls back to the stylesheet's near-white. */
function Appearance({ appearance, children }) {
  useEffect(() => {
    const previous = document.documentElement.dataset.appAppearance || loadAppearance();
    applyAppearance(appearance);
    applySavedAccent();
    return () => applyAppearance(previous);
  }, [appearance]);
  return children;
}
export default {
  ...visAnnotations,
  decorators: [(Story, context) => {
    /* The AI review suite mounts stories directly in the preview, outside any
       vitest beforeEach, and one browser context shares localStorage across
       every story page. Pin the default language to English here —
       synchronously, before the story (and its LangProvider) mounts — so a
       story renders in English unless it sets a language itself (a lang arg or
       an explicit write). The vitest pixel suite pins the same default in
       .storybook/vis.setup.js. */
    try { localStorage.setItem('ai-proxy-hub.app.lang', 'en'); } catch { /* Storage is optional. */ }
    return React.createElement(Appearance, { appearance: context.globals.appearance }, React.createElement(Story));
  }],
  globalTypes: { appearance: { description: 'Actual app appearance', toolbar: { icon: 'circlehollow', items: ['light', 'dark'] } } },
  initialGlobals: { appearance: 'dark' },
  parameters: { layout: 'fullscreen', options: { storySort: { order: ['Shared Components', 'Admin', ['Catalog'], 'App', ['Catalog', 'Fleet', ['Devices', 'Workspace', 'Device connection', 'Devices and Sessions', 'Chat', 'Layout', 'Pane Header', 'Pane Views']]] } } },
};
