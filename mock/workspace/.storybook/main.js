import { fileURLToPath } from 'node:url';
import { defineStorybookVis } from 'storybook-addon-vis/node';
import { visPaths } from './vis.config.mjs';

export default {
  framework: '@storybook/react-vite',
  /* Listed per directory rather than recursively: the Vis baseline folders under
     __visual__/<platform>/__baselines__/ are named <file>.stories.tsx, and a
     recursive glob would read those directory names as story files. */
  stories: ['../src/*.stories.tsx', '../src/acceptance/*.stories.tsx'],
  addons: ['@storybook/addon-docs', '@storybook/addon-vitest', defineStorybookVis({ visProjects: [visPaths] })],
  core: { disableTelemetry: true },
  viteFinal: config => ({
    ...config,
    plugins: [...(config.plugins ?? []), {
      name: 'storybook-device-fixture',
      enforce: 'pre',
      transform(code, id) {
        if (id.split('?')[0].endsWith('/web/app/src/fleet/usePreviewDevices.ts'))
          return code.replace('import.meta.env.DEV', 'true');
      },
    }],
    resolve: { ...config.resolve, alias: [
      { find: /^(?:\.\.\/)+app-metadata\.json$/, replacement: fileURLToPath(new URL('./app-metadata.fixture.json', import.meta.url)) },
      { find: /^(?:\.\.\/|\.\/)+harness\/api$/, replacement: fileURLToPath(new URL('../src/storybookAgentApi.js', import.meta.url)) },
      ...(Array.isArray(config.resolve?.alias) ? config.resolve.alias : Object.entries(config.resolve?.alias ?? {}).map(([find, replacement]) => ({ find, replacement }))),
    ], dedupe: ['react', 'react-dom', 'react-router-dom'] },
    server: { ...config.server, fs: { ...config.server?.fs, allow: ['.', '../../'] } },
  }),
};
