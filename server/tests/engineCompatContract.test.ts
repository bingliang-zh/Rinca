import express from 'express';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMPAT_PROFILES, configFromEnv, createCompatServer } from '../../deploy/engine-compat/compat';
import type { ModelEndpointPath } from '../src/providerCatalog';

// Cross-boundary gate for the engine compatibility layer. Declared tiers are
// only correct if the hub reads them back that way, so the generated openapi
// document and /models advertisement travel through the real self-host
// detection path, and one model additionally travels through the real harness
// thinking-level rules. A profile cannot ship unless the hub exposes exactly
// the tiers its table declares.
const OFF = 'none';
const EXPECTED: Record<string, { id: string; byEndpoint: Partial<Record<ModelEndpointPath, string[]>> }> = {
  strata: {
    id: 'qwen3.8-flash-next',
    byEndpoint: {
      '/responses': [OFF, 'low', 'medium', 'xhigh'],
      '/chat/completions': [OFF, 'low', 'medium', 'xhigh'],
      '/messages': [OFF, 'low', 'medium', 'xhigh'],
    },
  },
  'tensorfold-dsv41': {
    id: 'DeepSeek-V4.1-Flash-1017',
    byEndpoint: {
      '/responses': [OFF, 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      '/chat/completions': [OFF, 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      '/messages': [],
    },
  },
  'tensorfold-glm': {
    id: 'GLM-5.3-Flash-EXL3',
    byEndpoint: {
      '/responses': [OFF, 'low', 'high', 'max'],
      '/chat/completions': [OFF, 'low', 'high', 'max'],
    },
  },
  'tensorfold-qwen38': {
    id: 'qwen3.8-flash-next',
    byEndpoint: {
      '/responses': [OFF, 'low', 'medium', 'xhigh'],
      '/chat/completions': [OFF, 'low', 'medium', 'xhigh'],
      '/messages': [OFF, 'low', 'medium', 'xhigh'],
    },
  },
};

let root: string;
let engine: Server | null = null;
let compat: Server | null = null;
let baseUrl = '';

/** Stands in for the native engine: it reports ids only, never capabilities. */
async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

function configFor(profileId: string, enginePort: number, ids: { advertised: string; upstream?: string } = { advertised: EXPECTED[profileId].id }) {
  const profile = COMPAT_PROFILES[profileId];
  const env: NodeJS.ProcessEnv = {
    COMPAT_PROFILE: profileId,
    UPSTREAM_HOST: '127.0.0.1',
    UPSTREAM_PORT: String(enginePort),
    LISTEN_HOST: '127.0.0.1',
    LISTEN_PORT: '0',
    [`${profile.envPrefix}_MODEL_CONTEXT_LENGTHS`]: JSON.stringify({ [ids.advertised]: 131072 }),
    [`${profile.envPrefix}_IMAGE_INPUT_MODEL_IDS`]: JSON.stringify(profileId.startsWith('tensorfold-') ? [ids.advertised] : []),
  };
  if (ids.upstream) env[`${profile.envPrefix}_MODEL_ID_REWRITES`] = JSON.stringify({ [ids.upstream]: ids.advertised });
  return configFromEnv(env);
}

/** Starts a stand-in engine plus the compat layer in front of it. */
async function startPair(profileId: string, upstreamId = EXPECTED[profileId].id): Promise<void> {
  engine = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ object: 'list', data: [{ id: upstreamId, object: 'model' }] }));
  });
  const engineOrigin = await listen(engine);
  const config = configFor(profileId, Number(engineOrigin.split(':').pop()), { advertised: EXPECTED[profileId].id, upstream: upstreamId });
  compat = createCompatServer(config);
  baseUrl = `${await listen(compat)}/v1`;
}

async function detect(): Promise<Record<string, unknown>[]> {
  const endpoints = await import('../src/selfHostEndpoints');
  const catalog = await import('../src/providerCatalog');
  const saved = endpoints.saveSelfHostEndpoint({ name: 'compat', baseUrl });
  await catalog.detectSavedSelfHostEndpoint(saved.id);
  const state = await catalog.getProviderCatalog('self-host');
  return state.models as unknown as Record<string, unknown>[];
}

beforeEach(() => {
  vi.resetModules();
  root = mkdtempSync(join(tmpdir(), 'hub-engine-compat-'));
  process.env.AI_PROXY_HUB_DATA_DIR = root;
  baseUrl = '';
});

afterEach(async () => {
  for (const server of [compat, engine]) {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  compat = null;
  engine = null;
  vi.unstubAllGlobals();
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  delete process.env.PI_HARNESS_RUNTIMES;
  rmSync(root, { recursive: true, force: true });
});

describe('engine-compat contract', () => {
  it.each(Object.keys(EXPECTED))('%s: hub detection reads the declared tiers per endpoint', async (profileId) => {
    await startPair(profileId);
    const models = await detect();
    expect(models).toHaveLength(1);
    const model = models[0];
    const supports = (model.capabilities as { supports: Record<string, Partial<Record<ModelEndpointPath, string[]>>> }).supports;
    expect(supports.reasoning_effort_by_endpoint).toEqual(EXPECTED[profileId].byEndpoint);
    // A declared none tier is the off capability on every endpoint; no tiers
    // means the request carries no reasoning field. The wire spelling is the
    // caller's API standard, not a Hub label. Spec 60 "Standard Request Contract".
    const { modelThinkingOffMode } = await import('../src/modelThinkingOffMode');
    const declared = EXPECTED[profileId].byEndpoint['/messages'];
    if (declared !== undefined) {
      expect(modelThinkingOffMode(model as never, '/messages')).toBe(declared.includes(OFF) ? 'none' : 'omit');
    }
    expect(model.max_model_len).toBe(131072);
    if (profileId.startsWith('tensorfold-')) expect(model.input_modalities).toEqual(['text', 'image']);
    expect((model.supported_endpoints as { path: ModelEndpointPath }[]).map((endpoint) => endpoint.path).sort())
      .toEqual(Object.keys(EXPECTED[profileId].byEndpoint).sort());
  });

  it('advertises the rewritten model id instead of the verbose upstream id', async () => {
    await startPair('strata', 'qwen3.8-flash-next-nvfp4-gptq');
    const models = await detect();
    expect(models[0]).toMatchObject({ id: 'qwen3.8-flash-next', max_model_len: 131072 });
  });

  it('serves the document and health without an engine, and 404s an undeclared endpoint', async () => {
    compat = createCompatServer(configFor('tensorfold-glm', 1));
    const origin = await listen(compat);
    const spec = await (await fetch(`${origin}/openapi.json`)).json() as { paths: Record<string, unknown> };
    expect(Object.keys(spec.paths)).toEqual(['/v1/chat/completions', '/v1/responses']);
    expect((await fetch(`${origin}/messages`, { method: 'POST', body: '{}' })).status).toBe(404);
    expect((await fetch(`${origin}/health`)).status).toBe(503);
  });
});
