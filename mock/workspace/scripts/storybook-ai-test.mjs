import { spawn, spawnSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseReview, requirePassingReview, storySource } from './storybook-review-helpers.mjs';
import { componentTestCoverage, missingCaptures, visualSnapshotCoverage, obsoleteVisualSnapshots } from './storybook-ui-validation.mjs';
import { createLlmCallManager } from './llm-call-manager.mjs';
import { reasoningEffort, selectModels } from './storybook-model.mjs';
import { changedFilesFromGit, hasRelevantChanges, selectChangedReviewScope } from './storybook-changed.mjs';

const startedAt = Date.now();
let llmCalls = 0, inputTokens = 0, outputTokens = 0, totalTokens = 0, missingUsage = 0;
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const repoRoot = resolve(root, '../..');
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
const modelId = option('--model') || process.env.STORYBOOK_AI_MODEL || 'default';
const effortOption = option('--effort') || process.env.STORYBOOK_AI_EFFORT || 'high';
const resumeLog = option('--resume-log');
const changedBase = option('--changed-base') || process.env.STORYBOOK_AI_BASE_REF || '';
const changedFiles = (!nativeOnly && changedBase) ? changedFilesFromGit(repoRoot, changedBase) : null;
if (changedFiles && aiOnly && !hasRelevantChanges(changedFiles)) {
  console.log(`AI review skipped: no Storybook files changed relative to ${changedBase}.`);
  process.exit(0);
}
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
const headers = { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) };
const failures = [];
let server;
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
  let scopedStories = stories;
  let reviewCategories = true;
  if (changedFiles) {
    const scope = await selectChangedReviewScope({ changedFiles, stories, repoRoot, workspaceRoot: root });
    console.log(`AI review scope (${changedBase}): ${scope.mode} — ${scope.reason}`);
    scopedStories = scope.stories;
    reviewCategories = scope.reviewCategories;
  }
  const storiesToReview = scopedStories.filter(story => !completed.has(story.id));
  if (resumeLog) console.log(`Resuming: ${scopedStories.length - storiesToReview.length} passed stories skipped, ${storiesToReview.length} remain.`);
  if (!nativeOnly && (storiesToReview.length > 0 || reviewCategories)) {
  console.log('1/4 Reviewing story titles and source content with AI...');
  try {
    const skill = await readFile(join(root, '../../skills/storybook-review/SKILL.md'), 'utf8');
    const catalog = await request('/api/v1/models');
    const candidates = selectModels(catalog.data || [], modelId, catalog.default_model);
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
          const responsesPath = candidate.requestModel === 'default' ? '/api/v1/responses' : '/api/self-host/v1/responses';
          try { response = await request(responsesPath, { method: 'POST', body: JSON.stringify({ model: candidate.requestModel || candidate.id, reasoning: { effort }, input: [{ role: 'user', content }] }) }); }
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
    if (reviewCategories) {
      console.log('2/4 Reviewing Storybook category organization with AI...');
      const categoryPrompt = `Review the overall category structure. Return JSON {"status":"pass|fail|inconclusive","reason":"specific findings"}. Catalog: ${JSON.stringify(stories.map(({ id, title, name }) => ({ id, title, name })))}`;
      const result = await ask(categoryPrompt);
      console.log(`AI ${result.status.toUpperCase()} categories: ${result.reason}`);
      if (result.status !== 'pass') fail('AI category review', `${result.status}: ${result.reason}`);
    }
  } catch (error) { fail('AI review unavailable', error); }
  } else console.log(nativeOnly ? 'AI review skipped (--native-only).' : 'AI review skipped (no stories affected by diff).');
  if (!aiOnly) {
  const componentStarted = performance.now();
  console.log(update ? '3/4 Recording story snapshots...' : '3/4 Comparing story snapshots...');
  const native = spawnSync('pnpm', ['exec', 'vitest', 'run', '--project', 'storybook', ...(update ? ['--update'] : [])], {
    cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  process.stdout.write(native.stdout || '');
  process.stderr.write(native.stderr || '');
  const nativeOutput = `${native.stdout || ''}\n${native.stderr || ''}`.replace(/\x1b\[[0-9;]*m/g, '');
  if (/\bobsolete image snapshots? found\b/i.test(nativeOutput)) fail('Storybook component tests', 'obsolete image snapshots found');
  if (native.status !== 0) fail('Storybook component tests', `exit ${native.status ?? native.error?.message ?? 'unknown'}`);
  else if (!componentTestCoverage(nativeOutput, visualStories.length)) fail('Storybook component tests', `expected ${visualStories.length} passed tests with no skips`);
  const snapshotRoot = join(root, '__visual__', process.platform, '__baselines__');
  console.log('4/4 Checking screenshot coverage...');
  const baselines = await readdir(snapshotRoot, { recursive: true });
  const results = await readdir(join(snapshotRoot, '..', '__results__'), { recursive: true });
  for (const file of missingCaptures(baselines, results)) fail(file, 'snapshot not captured');
  const snapshotsBySource = Object.create(null);
  for (const file of baselines) {
    if (file.endsWith('.png')) (snapshotsBySource[dirname(file)] ??= []).push(basename(file));
  }
  const snapshotCoverage = visualSnapshotCoverage(visualStories, snapshotsBySource);
  for (const file of obsoleteVisualSnapshots(visualStories, snapshotsBySource)) fail('Storybook component tests', `obsolete visual golden: ${file}`);
  for (const story of snapshotCoverage.missing) fail(story.id, 'no interaction-state visual golden image');
  for (const story of snapshotCoverage.insufficient.filter(item => item.snapshots > 0)) fail(story.id, `only ${story.snapshots} visual golden(s); expected all declared interaction states`);
  console.log(`Visual state goldens: ${snapshotCoverage.total} across ${visualStories.length} stories; ${snapshotCoverage.multiState.length} stories cover multiple states.`);
  logTiming('Story snapshots and coverage checks', componentStarted);
  } else console.log('Storybook component and golden checks skipped (--ai-only).');
} catch (error) { fail('Storybook test setup', error); }
finally {
  if (server) { server.kill('SIGTERM'); }
}
console.log(`Storybook: ${failures.length} failure(s).`);
console.log(`Elapsed: ${((Date.now() - startedAt) / 1000).toFixed(1)}s; LLM calls: ${llmCalls}; tokens: ${totalTokens} (input ${inputTokens}, output ${outputTokens})${missingUsage ? `; ${missingUsage} response(s) missing usage` : ''}.`);
if (failures.length) process.exitCode = 1;
