import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Ordinary test runs stay fast. An enabled run must fail on missing browsers.
if (process.env.RUN_UI_TESTS !== '1') {
  console.log('Browser UI regression is disabled. Run pnpm --filter @hub/admin test:ui:full to enable it.');
  process.exit(0);
}
const { createServer } = await import('vite');
const { chromium } = await import('playwright');
const root = fileURLToPath(new URL('..', import.meta.url));
const output = path.join(root, 'test-results');
mkdirSync(output, { recursive: true });
const server = await createServer({ root, configFile: path.join(root, 'vite.config.ts'),
  server: { host: '127.0.0.1', port: 0, strictPort: false } });
let browser;
try {
  await server.listen();
  const address = server.httpServer.address();
  assert(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const executablePath = process.env.UI_BROWSER_EXECUTABLE;
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath }
    : existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' }) });
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const failures = [];
  const requests = [];
  let createCount = 0;
  let healthCount = 0;
  let lastSettingsPatch;
  const key = { id: 'test-key', name: 'Long test key name to verify wrapping without hiding actions', keyPrefix: 'hub-test',
    enabled: true, createdAt: 1, lastUsedAt: null, providers: {}, extraProviders: {},
    capabilities: { 'comfyui.models.manage': true, 'comfyui.plugins.manage': false } };
  const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, requests: 0, totalRequests: 0, successRate: null };
  const config = { azureLlm: { endpoint: 'https://saved.test', hasKey: true, configured: true, apiKey: 'sk-saved-legacy' },
    azure: { endpoint: '', configured: false, hasKey: false, imageModels: [], ttsModels: [] },
    azureSpeech: { region: '', configured: false, hasKey: false }, breezeTts: { baseUrl: '', configured: false },
    comfyui: { baseUrl: '', configured: false }, comfyuiOps: { baseUrl: '', hasToken: false, configured: false } };
  const idle = { runId: null, phase: 'idle', profiles: {}, resultStatus: null, startedAt: null,
    updatedAt: '2026-10-29T00:00:00Z', completedAt: null, error: null, revision: 1, nodes: [], report: null };
  const fulfill = (route, json, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(json) });
  await page.routeWebSocket('**/admin/api/preflight/ws', socket => { socket.send(JSON.stringify(idle)); });
  page.on('pageerror', error => failures.push(error.message));
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) { failures.push(`External request blocked: ${url.origin}`); return route.abort(); }
    if (url.pathname === '/health') { healthCount++; return fulfill(route, { status: 'ok' }); }
    if (!url.pathname.startsWith('/admin/api/')) return route.continue();
    requests.push(`${request.method()} ${url.pathname}`);
    const method = request.method();
    if (url.pathname === '/admin/api/csrf') return fulfill(route, { csrfToken: 'fixture-csrf' });
    if (url.pathname === '/admin/api/preflight' && method === 'GET') return fulfill(route, idle);
    if (url.pathname === '/admin/api/keys' && method === 'GET') return fulfill(route, [key]);
    if (url.pathname === '/admin/api/keys' && method === 'POST') {
      createCount++; await new Promise(resolve => setTimeout(resolve, 100));
      return fulfill(route, { ...key, key: 'hub-fixture-created' });
    }
    if (url.pathname === '/admin/api/providers') return fulfill(route, []);
    if (url.pathname === '/admin/api/providers/self-host/endpoints') return fulfill(route, []);
    if (url.pathname === '/admin/api/services' && method === 'GET') return fulfill(route, config);
    if (url.pathname === '/admin/api/services' && method === 'PATCH') {
      lastSettingsPatch = request.postDataJSON();
      config.azureLlm = { endpoint: lastSettingsPatch.azureLlmEndpoint, hasKey: false, configured: false };
      return fulfill(route, config);
    }
    if (url.pathname === '/admin/api/stats') return fulfill(route, { models: [], keys: [], grandTotal: totals, pricingTable: {} });
    if (url.pathname === '/admin/api/stats/models') return fulfill(route, { models: [], providerModels: [] });
    if (url.pathname === '/admin/api/stats/daily') return fulfill(route, { days: 30, summary: totals, series: [], byModel: [], byKey: null });
    if (url.pathname === '/admin/api/stats/recent') return fulfill(route, { rows: [], total: 0 });
    if (url.pathname === '/admin/api/stats/perf') return fulfill(route, { points: [], models: [], days: 30 });
    if (url.pathname === '/admin/api/comfyui/status') return fulfill(route, { error: 'Fixture service not configured' }, 503);
    failures.push(`Unmocked API request: ${method} ${url.pathname}`);
    return fulfill(route, { error: 'Unmocked fixture' }, 500);
  });
  const widths = [320, 390, 479, 480, 608, 720, 721, 768, 769, 1440];
  let columns768;
  for (const width of widths) {
    await page.setViewportSize({ width, height: width === 320 ? 568 : 900 });
    await page.goto(`${origin}/admin/`);
    await page.getByRole('button', { name: 'Settings · On' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
    assert.equal(await dialog.locator('.led-indicator').count(), 0, 'Permission cards must not have LEDs');
    const geometry = await dialog.evaluate(element => {
      const rect = element.getBoundingClientRect();
      const actions = element.querySelector('[data-modal-actions]').getBoundingClientRect();
      const cards = [...element.querySelectorAll('[aria-label="LLM providers"] [data-provider-summary] > [data-enabled]')];
      const firstY = cards[0].getBoundingClientRect().y;
      return { width: rect.width, left: rect.left, right: rect.right, bottom: rect.bottom,
        actionsBottom: actions.bottom, columns: cards.filter(card => Math.abs(card.getBoundingClientRect().y - firstY) < 1).length,
        overflow: element.scrollWidth > element.clientWidth + 1 };
    });
    assert(geometry.width <= 608.5 && geometry.left >= 0 && geometry.right <= width + 0.5, `Dialog bounds at ${width}`);
    assert(geometry.actionsBottom <= (width === 320 ? 568 : 900) && !geometry.overflow, `Visible actions without overflow at ${width}`);
    if (width < 480) assert.equal(geometry.columns, 1, `Single-row cards at ${width}`);
    if (width === 1440) assert.equal(geometry.columns, 4, 'Maximum dialog must fit four columns');
    if (width === 768) columns768 = geometry.columns;
    if (width === 769) assert.equal(geometry.columns, columns768, 'No reverse breakpoint at 768/769');
    await page.screenshot({ path: path.join(output, `key-settings-${width}.png`), fullPage: true });
    await page.keyboard.press('Escape');
    assert.equal(await page.getByRole('dialog').count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Settings · On' }).evaluate(element => element === document.activeElement), true);
    if (width === 320 || width === 1440) {
      await page.getByRole('button', { name: 'Run preflight' }).click();
      const coverage = page.getByRole('dialog', { name: 'Service preflight coverage' });
      const group = coverage.getByRole('group', { name: 'Self-Host coverage' });
      const quick = group.getByRole('button', { name: 'quick' });
      const full = group.getByRole('button', { name: 'full' });
      assert.equal(await group.evaluate(el => getComputedStyle(el.parentElement).flexDirection), width === 320 ? 'column' : 'row');
      await quick.click();
      assert.equal(await quick.getAttribute('aria-pressed'), 'true');
      /* quick/full is a knob switch flanked by clickable labels: the selected
         side reads as pressed (full opacity, text colour) and the knob sits on
         that side; the labels themselves stay background-less. */
      const look = el => { const s = getComputedStyle(el); return `${s.color}|${s.opacity}|${s.backgroundColor}`; };
      assert.notEqual(await quick.evaluate(look), await full.evaluate(look), 'Selected coverage must be visibly distinct');
      const knob = group.locator('input[type="checkbox"]').first();
      assert.equal(await knob.evaluate(el => el.checked), false, 'the knob rests on the quick side');
      await full.click();
      assert.equal(await full.getAttribute('aria-pressed'), 'true');
      assert.equal(await knob.evaluate(el => el.checked), true, 'the knob rests on the full side');
      const start = await coverage.getByRole('button', { name: 'Start preflight' }).boundingBox();
      assert(start && start.y >= 0 && start.y + start.height <= (width === 320 ? 568 : 900), 'Start remains in the viewport');
      await page.keyboard.press('Escape');
    }
    await page.goto(`${origin}/admin/providers`);
    const cards = page.locator('[data-provider-id]');
    await cards.first().waitFor();
    assert.equal(await cards.count(), 6);
    const badges = cards.locator('[data-provider-status-badge]');
    assert.equal(await badges.count(), 6, 'Every provider has a status badge');
    for (const badge of await badges.all()) {
      const padding = await badge.evaluate(element => [getComputedStyle(element).paddingLeft, getComputedStyle(element).paddingRight].map(parseFloat));
      assert(padding.every(value => value >= 8), `Status badge padding at ${width}`);
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    if (overflow) {
      const offenders = await page.evaluate(() => [...document.querySelectorAll('body *')].flatMap(el => {
        const { right } = el.getBoundingClientRect();
        return right > window.innerWidth + 1 ? [`${el.tagName}.${el.getAttribute('class') ?? ''} (${Math.round(right)}px)`] : [];
      }).slice(0, 10));
      assert.fail(`Providers horizontal overflow at ${width}: ${offenders.join(', ')}`);
    }
    if (width === 390 || width === 1440) await page.screenshot({ path: path.join(output, `providers-${width}.png`), fullPage: true });
    await page.getByRole('tab', { name: 'Extra', exact: true }).click();
    await page.getByLabel('Breeze TTS base URL').waitFor();
    if (width === 390 || width === 1440) await page.screenshot({ path: path.join(output, `extra-${width}.png`), fullPage: true });
  }
  // One shared runtime read for Layout + Dashboard (StrictMode may remount effects).
  await page.setViewportSize({ width: 1440, height: 900 });
  healthCount = 0;
  await page.goto(`${origin}/admin/`);
  await page.getByRole('button', { name: 'Settings · On' }).waitFor();
  assert.equal(healthCount, 1);
  await page.getByRole('button', { name: 'New Key' }).click();
  await page.getByPlaceholder('Key name').fill('Single-flight fixture');
  await page.getByPlaceholder('Key name').press('Enter');
  await page.getByPlaceholder('Key name').press('Enter').catch(() => {});
  await page.getByRole('dialog', { name: 'API Key Created' }).waitFor();
  assert.equal(createCount, 1);
  await page.getByRole('button', { name: 'I have copied the key' }).click();
  await page.getByRole('link', { name: /Providers/ }).click();
  await page.getByRole('button', { name: 'Open Azure settings' }).click();
  const azureDialog = page.getByRole('dialog', { name: 'Azure settings' });
  await azureDialog.getByLabel('Azure endpoint').fill('https://changed.test');
  // exact: the SecretInput reveal button is named "Show Azure API key" and a
  // substring getByLabel would resolve both.
  const azureKey = azureDialog.getByLabel('Azure API key', { exact: true });
  // The stored key reads back verbatim; clearing the field and applying is the
  // delete gesture (the old "Remove key" button is gone).
  await azureKey.waitFor();
  assert.equal(await azureKey.inputValue(), 'sk-saved-legacy', 'the stored key reads back verbatim');
  await azureKey.fill('');
  const settingsResponse = page.waitForResponse(response => response.url().endsWith('/admin/api/services') && response.request().method() === 'PATCH');
  await azureDialog.getByRole('button', { name: 'Apply' }).click();
  await settingsResponse;
  await page.waitForFunction(() => {
    const dialog = document.querySelector('[role="dialog"]');
    return [...(dialog?.querySelectorAll('button') ?? [])].some(button => button.textContent === 'Close' && !button.disabled);
  });
  assert.deepEqual(lastSettingsPatch, { azureLlmEndpoint: 'https://changed.test', azureLlmKey: '' });
  await azureDialog.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('tab', { name: 'Extra', exact: true }).click();
  const draft = page.getByLabel('Breeze TTS base URL');
  await draft.fill('http://unsaved.test:7860');
  await page.getByRole('tab', { name: 'LLM', exact: true }).click();
  await page.getByRole('tab', { name: 'Extra', exact: true }).click();
  assert.equal(await draft.inputValue(), 'http://unsaved.test:7860');
  const draftUrl = page.url();
  const dismissed = page.waitForEvent('dialog');
  await page.getByRole('link', { name: /Usage/ }).click();
  const cancel = await dismissed;
  assert.match(cancel.message(), /unsaved changes/i);
  await cancel.dismiss();
  assert.equal(page.url(), draftUrl, 'Cancelling discard keeps the current provider tab');
  assert.equal(await draft.inputValue(), 'http://unsaved.test:7860');
  const accepted = page.waitForEvent('dialog');
  await page.getByRole('link', { name: /Usage/ }).click();
  const discard = await accepted;
  assert.match(discard.message(), /unsaved changes/i);
  await discard.accept();
  await page.getByRole('heading', { name: 'LLM usage', exact: true }).waitFor();
  assert.equal(await page.getByText(/Last checked/).count(), 0);
  // A cold Usage visit must not create provider/auth effects.
  requests.length = 0;
  await page.goto(`${origin}/admin/usage`);
  await page.getByRole('heading', { name: 'LLM usage', exact: true }).waitFor();
  assert(!requests.some(request => /\/providers|\/services/.test(request)), 'Usage must not read providers or authentication');
  assert.deepEqual(failures, []);
  console.log(`Browser UI regression passed: ${widths.length} widths, badge padding, modal bounds/focus, key removal, drafts, route guards, single-flight creation, cold Usage.`);
  console.log(`Screenshots: ${output}`);
} finally {
  await browser?.close();
  await server.close();
}
