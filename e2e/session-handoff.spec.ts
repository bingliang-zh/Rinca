import { expect, it } from 'vitest';
import { startTuiWheelEnvironment, waitFor } from './harness/tui-wheel.js';

// Use the Go Gateway lab, not the legacy Node gateway. Running pi separately
// inside the device container is the same session boundary as an SSH login.
it('continues one Fleet session in native Pi and back, live and after worker exit', async () => {
  const env = await startTuiWheelEnvironment();
  try {
    const device = async (command: string) => {
      const { exitCode, output } = await env.exec(`export PI_CODING_AGENT_DIR=/tmp/pi-agent; ${command}`);
      expect(exitCode, output).toBe(0);
      return output.trim();
    };
    await waitFor(async () => {
      await device('test -f /tmp/expected.json');
      const { devices } = await (await fetch(`${env.base}/api/fleet/devices`)).json();
      expect(devices).toHaveLength(1);
    }, 'Go gateway enrollment');
    await device('curl -fsS -X POST http://127.0.0.1:5100/finish');
    const workspace = await (await fetch(`${env.base}/api/fleet/workspaces`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })).json();
    const open = async () => {
      const page = await env.browser.newPage({ viewport: { width: 1600, height: 1000 } });
      await page.goto(`${env.base}/app/fleet`);
      await page.getByRole('button', { name: workspace.name, exact: true }).first().click();
      await page.waitForSelector('[data-pane-view-trigger]');
      return page;
    };
    const page = await open();
    await page.click('[data-pane-view-trigger]');
    await page.getByRole('option', { name: 'Devices' }).click();
    await page.click('[data-device-new-session]');
    const editor = page.locator('[data-chat-composer] textarea');
    const log = page.locator('[data-chat-log]');
    await editor.fill('Fleet handoff start', { timeout: 60_000 });
    await editor.press('Enter');
    await log.getByText('Working on it').first().waitFor({ timeout: 60_000 });
    // Locate the browser-created session, not the lab's pre-existing fixture.
    const file = await device(`grep -rlF 'Fleet handoff start' /tmp/pi-agent/sessions --include='*.jsonl'`);
    expect(file).toMatch(/^\/tmp\/pi-agent\/sessions\/[^'\n]+\.jsonl$/);
    const resume = (message: string) => device(`pi --session '${file}' --model fixture/fixture -p '${message}'`);
    expect(await resume('SSH live continuation')).toContain('Working on it');
    // No navigation, reload or snapshot probe should be needed to update Chat.
    await log.getByText('SSH live continuation', { exact: true }).waitFor();
    await editor.fill('Fleet follow-up');
    await editor.press('Enter');
    await log.getByText('Working on it').nth(2).waitFor();
    await page.close();

    // Only stop the single worker inside this test's isolated device.
    await device(`node --input-type=module -e '
      import fs from "node:fs";
      const workers = fs.readdirSync("/proc").filter(pid => {
        try { return fs.readFileSync("/proc/"+pid+"/cmdline", "utf8").split("\\0")[1] === "/repo/hub-fleet-gateway/pi-native-worker.mjs"; }
        catch { return false; }
      });
      if (workers.length !== 1) throw Error("Expected one Pi worker: "+workers);
      process.kill(Number(workers[0]), "SIGKILL");'`);
    expect(await resume('SSH after exit')).toContain('Working on it');
    const reopened = await open();
    const history = reopened.locator('[data-chat-log]');
    await history.getByText('SSH after exit', { exact: true }).waitFor();
    const text = await history.innerText();
    expect(text).toMatch(/Fleet handoff start.*SSH live continuation.*Fleet follow-up.*SSH after exit/s);
  } catch (error) {
    for (const context of env.browser.contexts()) for (const page of context.pages()) {
      console.log((await page.locator('body').innerText()).slice(-800));
    }
    console.log((await env.exec('tail -8 /tmp/gateway.log; tail -8 /tmp/hub.log')).output);
    throw error;
  } finally {
    await env.stop();
  }
});
