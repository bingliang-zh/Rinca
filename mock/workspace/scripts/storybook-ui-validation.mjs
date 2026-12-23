// Vitest must execute every indexed story; a green process can still contain skips.
export function componentTestCoverage(output, expected) {
  const text = output.replace(/\x1b\[[0-9;]*m/g, '');
  const summary = text.match(/\bTests\s+([^\n]+)/)?.[1] || '';
  const passed = Number(summary.match(/\b(\d+) passed\b/)?.[1] || 0);
  const total = Number(summary.match(/\((\d+)\)/)?.[1] || 0);
  return passed === expected && total === expected && !/\b\d+ (?:skipped|failed|todo)\b/.test(summary);
}

export function obsoleteGoldens(stories, files) {
  const expected = new Set(stories.map(story => `${story.id}.png`));
  return files.filter(name => name.endsWith('.png') && !expected.has(name));
}

export function viewportCaptureCoverage(stories, files) {
  const captured = new Set(files);
  return {
    missing: stories.filter(({ id }) => !captured.has(`${id}.png`)).map(({ id }) => id),
    unexpected: obsoleteGoldens(stories, files),
  };
}

export function visualSnapshotCoverage(stories, snapshotsBySource) {
  const slug = value => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const coverage = stories.map(story => {
    const source = story.importPath?.replace(/^\.\/src\//, '');
    const prefix = `${slug(story.name)}-`;
    const snapshots = (snapshotsBySource[source] || []).filter(name => name.endsWith('.png') && name.startsWith(prefix));
    return { id: story.id, snapshots: snapshots.length };
  });
  const missing = coverage.filter(item => item.snapshots === 0);
  const insufficient = coverage.filter(item => item.snapshots < (VISUAL_STATE_MINIMUMS[item.id] || 1));
  return { missing, insufficient, multiState: coverage.filter(item => item.snapshots > 1), total: coverage.reduce((sum, item) => sum + item.snapshots, 0) };
}

const VISUAL_STATE_MINIMUMS = {
  'admin-engine-device--device-card': 2,
  'admin-engine-device--engine-enrollment': 5,
  'app-fleet-workspace--rename-workspace': 2,
  'app-fleet-workspace--duplicate-and-create-workspace': 2,
  'app-fleet-workspace--delete-and-recreate-last-workspace': 2,
  'app-fleet-device-connection--disconnected': 2,
  'app-fleet-devices--session-flow': 2,
  'app-fleet-devices--enroll-device-modal': 2,
  'app-fleet-devices-and-sessions--device-rows-stay-editable-and-full-width': 3,
  'app-fleet-devices-and-sessions--one-order-shared-by-both-views': 2,
  'app-fleet-devices-and-sessions--device-starts-and-deletes-its-session': 6,
  'app-fleet-devices-and-sessions--session-preparation-stays-pane-local': 2,
  'app-fleet-devices-and-sessions--two-devices-remain-interactive-and-persist-history': 3,
  'app-fleet-chat--modes-read-differently-and-keep-the-draft': 3,
  'app-fleet-chat--a-slash-turn-reaches-the-agent': 2,
  'app-fleet-chat--mode-switch-keeps-the-draft': 2,
  'app-fleet-layout--board-reads-chinese-in-both-appearances': 2,
  'app-fleet-layout--board-reads-english-in-both-appearances': 2,
  'app-fleet-layout--compact-layout-uses-footer-without-frame': 1,
  'app-fleet-layout--focus-frame-only-with-several-panes': 2,
  'app-fleet-pane-header--one-control-family': 2,
  'app-fleet-pane-header--retire-order-at-every-width': 5,
  'app-fleet-pane-header--split-stays-out-of-history': 2,
  'app-fleet-pane-header--leaf-navigation-across-views-and-split': 3,
  'app-chat-real-page--chat': 4,
  'shared-components-double-confirm-dialog--anchored-confirmation': 2,
};

export function obsoleteVisualSnapshots(stories, snapshotsBySource) {
  const slug = value => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const used = new Set(stories.map(story => {
    const prefix = `${slug(story.name)}-`;
    const source = story.importPath?.replace(/^\.\/src\//, '');
    return (snapshotsBySource[source] || []).filter(name => name.endsWith('.png') && name.startsWith(prefix)).map(name => `${source}/${name}`);
  }).flat());
  return Object.entries(snapshotsBySource).flatMap(([source, files]) => files.filter(name => name.endsWith('.png') && !used.has(`${source}/${name}`)).map(name => `${source}/${name}`));
}
