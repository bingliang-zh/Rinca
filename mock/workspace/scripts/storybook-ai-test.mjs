import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, copyFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { visualTimezone } from '../.storybook/vis.config.mjs';
import { parseReview, requirePassingReview, storySource } from './storybook-review-helpers.mjs';
import { componentTestCoverage, obsoleteGoldens, visualSnapshotCoverage, obsoleteVisualSnapshots } from './storybook-ui-validation.mjs';
import { createLlmCallManager } from './llm-call-manager.mjs';
import { reasoningEffort, selectModels } from './storybook-model.mjs';
import { captureTextRasterFacts } from './text-raster.mjs';
import { checkTextRaster, needsTextRasterFacts } from './text-raster-gate.mjs';

const startedAt = Date.now();
let llmCalls = 0, inputTokens = 0, outputTokens = 0, totalTokens = 0, missingUsage = 0;
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
const logTiming = (phase, start) => console.log(`[pixel timing] ${phase}: ${((performance.now() - start) / 1000).toFixed(1)}s`);
const update = args.includes('--update-goldens');
const aiOnly = args.includes('--ai-only');
const nativeOnly = args.includes('--native-only');
if (aiOnly && nativeOnly) throw new Error('--ai-only and --native-only cannot be combined');
const visualContainer = process.env.STORYBOOK_VISUAL_CONTAINER === '1';
if (!aiOnly && !visualContainer) throw new Error('Run pnpm test:sb:ui to use the pinned Linux screenshot environment.');
const option = name => {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`${name} requires a value`);
  return args[index + 1];
};
const modelId = option('--model') || process.env.STORYBOOK_AI_MODEL || 'GLM-5.3-Flash-EXL3';
const effortOption = option('--effort') || process.env.STORYBOOK_AI_EFFORT || 'high';
const resumeLog = option('--resume-log');
let url = process.env.STORYBOOK_URL;
const api = (process.env.STORYBOOK_AI_ENDPOINT || '').replace(/\/$/, '');
if (!nativeOnly && !api) {
  console.error('STORYBOOK_AI_ENDPOINT is not configured: the AI review talks to a self-hosted inference endpoint, which is a per-environment secret, never a committed default.');
  process.exit(2);
}
let apiKey = process.env.STORYBOOK_AI_API_KEY || '';
if (!nativeOnly && !apiKey) {
  console.error('STORYBOOK_AI_API_KEY is not configured: the AI review needs the endpoint key from the environment.');
  process.exit(2);
}
const baseline = join(root, '__visual__', process.platform, '__baselines__', '__page__');
const artifactDir = process.env.STORYBOOK_ARTIFACT_DIR;
if (artifactDir) await mkdir(artifactDir, { recursive: true });
const tmp = await mkdtemp(join(artifactDir || tmpdir(), 'storybook-ai-test-'));
const actual = join(tmp, 'actual'), expected = join(tmp, 'expected'), comparable = join(tmp, 'comparable');
await Promise.all([mkdir(actual), mkdir(expected), mkdir(comparable), mkdir(baseline, { recursive: true })]);
const headers = { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) };
const failures = [], evidence = [];
let server, browser;
const request = async (path, options = {}) => {
  const response = await fetch(api + path, { ...options, headers, signal: AbortSignal.timeout(120000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 400)}`);
  return response.json();
};
const fail = (name, error) => { const message = `${name}: ${error instanceof Error ? error.message : error}`; failures.push(message); console.error(`FAIL ${message}`); };
const ready = async () => { try { const r = await fetch(`${url}/index.json`, { signal: AbortSignal.timeout(1500) }); return r.ok && (await r.json()).entries; } catch { return null; } };
async function previewPort() {
  const socket = createServer();
  await new Promise((resolve, reject) => socket.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return port;
}
try {
  const python = 'python3';
  if (!aiOnly && !update && spawnSync(python, ['-c', 'from PIL import Image, ImageChops'], { stdio: 'ignore' }).status !== 0) {
    throw new Error('Pillow is missing from the Storybook UI test image.');
  }
  const discoveryStarted = performance.now();
  let entries;
  if (url) entries = await ready();
  else {
    // An existing development server may be serving a different config or checkout.
    // Test containers have their own loopback; a stable origin keeps command text deterministic.
    const port = visualContainer ? 6006 : await previewPort();
    url = `http://127.0.0.1:${port}`;
    const packagePath = createRequire(import.meta.url).resolve('storybook/package.json');
    const { bin } = JSON.parse(await readFile(packagePath, 'utf8'));
    server = spawn(process.execPath, [resolve(dirname(packagePath), bin), 'dev', '-p', String(port), '--host', '127.0.0.1', '--no-open', '--ci'], { cwd: root, stdio: 'ignore' });
    for (let i = 0; i < 90 && !entries && server.exitCode === null; i++) {
      await new Promise(r => setTimeout(r, 1000));
      entries = await ready();
    }
  }
  if (!entries) throw new Error(`Cannot access Storybook index at ${url}`);
  const stories = Object.values(entries).filter(item => item.type === 'story');
  if (!stories.length) throw new Error('No stories found');
  const visualStories = stories.filter(story => story.tags?.includes('test'));
  if (!aiOnly) logTiming('Story discovery', discoveryStarted);
  const completed = resumeLog ? new Set([...((await readFile(resumeLog, 'utf8')).matchAll(/^AI PASS (\S+):/gm))].map(match => match[1])) : new Set();
  const storiesToReview = stories.filter(story => !completed.has(story.id));
  if (resumeLog) console.log(`Resuming: ${stories.length - storiesToReview.length} passed stories skipped, ${storiesToReview.length} remain.`);
  if (!nativeOnly) {
  console.log('1/4 Reviewing story titles and source content with AI...');
  try {
    const skill = await readFile(join(root, '../../skills/storybook-review/SKILL.md'), 'utf8');
    const catalog = await request('/api/v1/models');
    const candidates = selectModels(catalog.data || [], modelId);
    if (effortOption) for (const candidate of candidates) reasoningEffort(candidate, effortOption);
    let selected;
    const runLlm = createLlmCallManager({ onRetry: (attempt, error) => console.warn(`AI review attempt failed (${error.message}); retry ${attempt}/2.`) });
    const ask = (text, storyId) => {
      let candidateIndex = 0, invalidOutput = false;
      return runLlm(async () => {
        const candidate = selected ?? candidates[candidateIndex];
        const effort = reasoningEffort(candidate, effortOption);
        const content = [{ type: 'input_text', text: `${skill}\n\n${text}${invalidOutput ? '\n\nReturn exactly one JSON object, with no Markdown, extra objects, or trailing text.' : ''}` }];
        let result;
        try {
          llmCalls++;
          let response;
          try { response = await request('/api/self-host/v1/responses', { method: 'POST', body: JSON.stringify({ model: candidate.id, reasoning: { effort }, input: [{ role: 'user', content }] }) }); }
          catch (error) { missingUsage++; throw error; }
          if (response.usage && Number.isFinite(response.usage.total_tokens)) {
            inputTokens += response.usage.input_tokens || 0; outputTokens += response.usage.output_tokens || 0; totalTokens += response.usage.total_tokens;
          } else missingUsage++;
          try { result = parseReview(response); }
          catch (error) { invalidOutput = true; throw error; }
        } catch (error) {
          if (!selected && candidateIndex < candidates.length - 1) candidateIndex++;
          throw new Error(`${storyId ?? 'Category review'}: ${error.message}`, { cause: error });
        }
        selected = candidate;
        return storyId ? requirePassingReview(result, storyId) : result;
      });
    };
    const review = async item => {
      try {
        const source = await storySource(root, item);
        const result = await ask(`Review only the specified title and story source; do not request component implementation or type declarations, or treat their absence or missing assertions alone as a mismatch. Return JSON {"status":"pass|fail|inconclusive","reason":"specific source evidence"}. Story: ${JSON.stringify(source)}`, item.id);
        console.log(`AI PASS ${item.id}: ${result.reason}`);
      } catch (error) { fail(`AI story ${item.id}`, error); }
    };
    // Select the first usable model once; the rest share the two-slot queue.
    if (storiesToReview.length) await review(storiesToReview[0]);
    let nextStory = 1;
    await Promise.all(Array.from({ length: 2 }, async () => {
      while (nextStory < storiesToReview.length) await review(storiesToReview[nextStory++]);
    }));
    console.log('2/4 Reviewing Storybook category organization with AI...');
    const categoryPrompt = `Review the overall category structure. Return JSON {"status":"pass|fail|inconclusive","reason":"specific findings"}. Catalog: ${JSON.stringify(stories.map(({ id, title, name }) => ({ id, title, name })))}`;
    const result = await ask(categoryPrompt);
    console.log(`AI ${result.status.toUpperCase()} categories: ${result.reason}`);
    if (result.status !== 'pass') fail('AI category review', `${result.status}: ${result.reason}`);
  } catch (error) { fail('AI review unavailable', error); }
  } else console.log('AI review skipped (--native-only).');
  if (!aiOnly) {
  const componentStarted = performance.now();
  console.log(process.env.VITE_VIS_CREATE === '1'
    ? '3/4 Running Storybook component tests (creating missing snapshots only)...'
    : '3/4 Running Storybook component tests (no snapshot updates)...');
  // One recorder entry point: --update-goldens refreshes BOTH golden trees —
  // the vitest interaction baselines (--update below) and the page goldens
  // under __baselines__/__page__ (written after the captures).
  const native = spawnSync('pnpm', ['exec', 'vitest', 'run', '--project', 'storybook', ...(update ? ['--update'] : [])], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  process.stdout.write(native.stdout || '');
  process.stderr.write(native.stderr || '');
  const nativeOutput = `${native.stdout || ''}\n${native.stderr || ''}`.replace(/\x1b\[[0-9;]*m/g, '');
  if (/\bobsolete image snapshots? found\b/i.test(nativeOutput)) fail('Storybook component tests', 'obsolete image snapshots found');
  if (native.status !== 0) fail('Storybook component tests', `exit ${native.status ?? native.error?.message ?? 'unknown'}`);
  else if (!componentTestCoverage(nativeOutput, visualStories.length)) fail('Storybook component tests', `expected ${visualStories.length} passed tests with no skips`);
  const snapshotRoot = join(root, '__visual__', process.platform, '__baselines__');
  const snapshotsBySource = Object.fromEntries(await Promise.all([...new Set(visualStories.map(story => story.importPath?.replace(/^\.\/src\//, '')).filter(Boolean))].map(async source => {
    try { return [source, await readdir(join(snapshotRoot, source))]; } catch { return [source, []]; }
  })));
  const snapshotCoverage = visualSnapshotCoverage(visualStories, snapshotsBySource);
  for (const file of obsoleteVisualSnapshots(visualStories, snapshotsBySource)) fail('Storybook component tests', `obsolete visual golden: ${file}`);
  for (const story of snapshotCoverage.missing) fail(story.id, 'no interaction-state visual golden image');
  for (const story of snapshotCoverage.insufficient.filter(item => item.snapshots > 0)) fail(story.id, `only ${story.snapshots} visual golden(s); expected all declared interaction states`);
  console.log(`Visual state goldens: ${snapshotCoverage.total} across ${visualStories.length} stories; ${snapshotCoverage.multiState.length} stories cover multiple states.`);
  for (const name of obsoleteGoldens(visualStories, await readdir(baseline)))
    fail('Golden image comparison', `obsolete golden: ${name}`);
  logTiming('Interaction snapshots and coverage checks', componentStarted);
  console.log(`4/4 Rendering and comparing ${visualStories.length} stories...`);
  const captureStarted = performance.now();
    // Same rasterization pins as the vitest browser project, so both golden
  // trees record the one deterministic text pipeline.
  browser = await chromium.launch({ headless: true, args: ['--font-render-hinting=full', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-gpu', '--disable-avx', '--disable-avx2'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, reducedMotion: 'reduce', timezoneId: visualTimezone });
  // Each story renders in its own page, so pages capture independently; a
  // small pool overlaps navigation and settle waits across stories.
  // newPage/exposeBinding race inside a context on this Playwright build
  // (undefined addBinding), so page creation and binding stay serialized;
  // everything after them — navigation, settle waits, screenshots — runs
  // concurrently across the pool.
  let gate = Promise.resolve();
  const newBoundPage = () => {
    const next = gate.then(async () => {
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
      await page.exposeBinding('__hubScreenshotViewport', (_source, width, height) => page.setViewportSize({ width, height }));
      return { page, errors };
    });
    gate = next.catch(() => {});
    return next;
  };
  const acceptedRaster = new Set();
  const capturePool = async story => {
    const { page, errors } = await newBoundPage();
    try {
      await page.goto(`${url}/iframe.html?id=${encodeURIComponent(story.id)}&viewMode=story`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForFunction(id => {
        const render = window.__STORYBOOK_PREVIEW__?.storyRenders?.find(r => r.id === id);
        return render && ['finished', 'errored'].includes(render.phase);
      }, story.id, { timeout: 30000 });
      const details = await page.evaluate(id => ({ phase: window.__STORYBOOK_PREVIEW__.storyRenders.find(r => r.id === id).phase,
        hasPlay: typeof window.__STORYBOOK_PREVIEW__.storyRenders.find(r => r.id === id).story?.playFunction === 'function',
      }), story.id);
      if (!details.hasPlay) fail(story.id, 'no interaction play function available in Storybook preview');
      if (details.phase !== 'finished' || errors.length) throw new Error(`Story render/interaction failed: ${errors.join('; ') || details.phase}`);
      const file = `${story.id}.png`, path = join(actual, file);
      await page.mouse.move(-1, -1);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      // The first paint can rasterize glyphs differently from later paints.
      const screenshot = () => page.screenshot({ animations: 'disabled' });
      let previous = await screenshot();
      for (let pass = 0; pass < 8; pass++) {
        const next = await screenshot();
        if (previous.equals(next)) break;
        previous = next;
      }
      await writeFile(path, previous);
      evidence.push({ id: story.id });
      if (!update) {
        try { await copyFile(join(baseline, file), join(expected, file)); }
        catch { fail(story.id, `missing golden: ${join(baseline, file)}`); return; }
        await copyFile(path, join(comparable, file));
        const key = `__page__/${file}`;
        if (needsTextRasterFacts(key) && await checkTextRaster(key, previous, await page.evaluate(captureTextRasterFacts))) {
          acceptedRaster.add(file);
        }
      }
    } catch (error) { fail(story.id, error); }
    finally { await page.close(); }
  };
  const pool = Number(process.env.HUB_CAPTURE_CONCURRENCY ?? 4);
  const queue = visualStories.slice();
  await Promise.all(Array.from({ length: Math.min(pool, queue.length) }, async () => {
    while (queue.length) await capturePool(queue.shift());
  }));
  logTiming('Page capture and artifact staging', captureStarted);
  const goldenStarted = performance.now();
  if (update && !failures.length && evidence.length === visualStories.length) {
    for (const { id } of evidence) await copyFile(join(actual, `${id}.png`), join(baseline, `${id}.png`));
    console.log(`Updated ${evidence.length} golden images for review.`);
  } else if (update) {
    console.error('Golden images were not updated because the run did not fully pass.');
  }
  if (!update && evidence.length) {
    const goldenNames = new Set(await readdir(expected));
    const missing = evidence.filter(item => !goldenNames.has(`${item.id}.png`));
    if (goldenNames.size) {
      // Raw RGBA counting has no perceptual/AA filter, so its budget is the
      // unfiltered floor: half of visShot's capped perceptual allowance.
      const comparison = spawnSync(python, [join(root, 'tests/compare-pixels.py'), expected, comparable, '--max-different', '32',
        ...[...acceptedRaster].sort().flatMap(file => ['--accepted-text-raster', file])], { stdio: 'inherit' });
      if (comparison.status !== 0) fail('Golden image comparison', '32-pixel tolerance exceeded');
    }
    if (missing.length) fail('Golden image comparison', `${missing.length} rendered stories have no page-level golden image`);
  }
  logTiming(update ? 'Page golden update' : 'Page pixel comparison', goldenStarted);
  } else console.log('Storybook component and golden checks skipped (--ai-only).');
} catch (error) { fail('Storybook test setup', error); }
finally {
  await browser?.close();
  if (server) { server.kill('SIGTERM'); }
  if (artifactDir || (failures.length && evidence.length)) console.error(`Storybook screenshot artifacts: ${tmp}`);
  else await rm(tmp, { recursive: true, force: true });
}
console.log(`Storybook AI test: ${evidence.length} stories rendered; ${failures.length} failure(s).`);
console.log(`Elapsed: ${((Date.now() - startedAt) / 1000).toFixed(1)}s; LLM calls: ${llmCalls}; tokens: ${totalTokens} (input ${inputTokens}, output ${outputTokens})${missingUsage ? `; ${missingUsage} response(s) missing usage` : ''}.`);
if (failures.length) process.exitCode = 1;
