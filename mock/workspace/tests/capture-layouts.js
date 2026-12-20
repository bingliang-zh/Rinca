async (acceptance) => {
  const output = '/Users/ryo/Projects/ai-proxy-hub/mock/workspace/public/__review';
  const page = await acceptance.context().newPage(), captures = [];
  const capture = async (name, group) => {
    await page.locator('.ws').screenshot({ path: `${output}/${name}.png`, scale: 'css', animations: 'disabled' });
    captures.push({ name, group });
  };
  try {
    await page.setViewportSize({ width: 1200, height: 800 });
    const selectors = { sessions: '.ss .session-row', chat: '.composer textarea:visible', kanban: '.kb .card', devices: '.device-row' };
    for (const appearance of ['light', 'dark']) for (const view of Object.keys(selectors)) {
      await page.goto(`http://127.0.0.1:6006/iframe.html?id=app-fleet-workspace--playground&args=view:${view};width:328&globals=appearance:${appearance}`);
      await page.bringToFront();
      await page.locator(selectors[view]).first().waitFor();
      await capture(`app-${view}-${appearance}`, 'App');
    }
    await page.goto('http://127.0.0.1:6006/iframe.html?id=app-fleet-devices--playground&args=width:328');
    await page.locator('.device-row').first().waitFor();
    await capture('devices-inline-editing', 'Devices');
    await page.goto('http://127.0.0.1:6006/iframe.html?id=app-fleet-devices--session-flow');
    await page.locator('.device-new-session').first().waitFor();
    await capture('flow-device-session', 'Flow');
    return { captures: captures.length, path: output,
      next: 'Run node mock/workspace/tests/render-captures.mjs to refresh the review page.' };
  } finally { await page.close(); await acceptance.bringToFront(); }
}
