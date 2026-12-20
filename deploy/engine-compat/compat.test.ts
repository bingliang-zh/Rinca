import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import {
  COMPAT_PROFILES, adaptMessagesRequest, adaptResponsesRequest, adaptResponsesResult, adaptSseEvent, buildOpenApiDocument,
  configFromEnv, createCompatServer, createDialectMap, patchModelsPayload, resolveProfile,
} from './compat';

/** Both public spellings must reach the same upstream route. */
async function routeStatuses(config: ReturnType<typeof configFromEnv>, path: string): Promise<number[]> {
  const server = createCompatServer(config);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const statuses: number[] = [];
  for (const candidate of [path, `/v1${path}`]) {
    statuses.push((await fetch(`${origin}${candidate}`, { method: 'POST', body: '{}' })).status);
  }
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return statuses;
}

function propertiesOf(document: Record<string, unknown>, path: string): Record<string, unknown> {
  const post = (document.paths as Record<string, { post: { requestBody: { content: Record<string, { schema: { properties: Record<string, unknown> } }> } } }>)[path].post;
  return post.requestBody.content['application/json'].schema.properties;
}

function configFor(profileId: string, upstreamPort = 8080) {
  const prefix = resolveProfile(profileId).envPrefix;
  return configFromEnv({
    COMPAT_PROFILE: profileId,
    UPSTREAM_PORT: String(upstreamPort),
    [`${prefix}_MODEL_CONTEXT_LENGTHS`]: JSON.stringify({ 'model-x': 131072 }),
    [`${prefix}_IMAGE_INPUT_MODEL_IDS`]: JSON.stringify(['model-x']),
  });
}

describe('profile configuration', () => {
  it('requires model facts from env instead of defaulting them', () => {
    expect(() => configFromEnv({ COMPAT_PROFILE: 'tensorfold-glm' })).toThrow(/GLM_MODEL_CONTEXT_LENGTHS is required/);
    expect(() => configFromEnv({ COMPAT_PROFILE: 'strata', STRATA_MODEL_CONTEXT_LENGTHS: '{"a":1}' }))
      .toThrow(/STRATA_IMAGE_INPUT_MODEL_IDS is required/);
    // An empty image list is a declaration; only the id rewrite map is optional.
    expect(configFromEnv({ COMPAT_PROFILE: 'strata', STRATA_MODEL_CONTEXT_LENGTHS: '{"a":1}', STRATA_IMAGE_INPUT_MODEL_IDS: '[]' })
      .upstreamPort).toBe(8080);
  });

  it('registers routes from the declared endpoints', () => {
    const glm = buildOpenApiDocument(COMPAT_PROFILES['tensorfold-glm']);
    expect(Object.keys((glm.paths as Record<string, unknown>))).toEqual(['/v1/chat/completions', '/v1/responses']);
    // Declared but uncontrolled: the DS messages route exists without an effort enum.
    const dsv = buildOpenApiDocument(COMPAT_PROFILES['tensorfold-dsv41']);
    expect(propertiesOf(dsv, '/v1/messages')).not.toHaveProperty('output_config');
    expect(propertiesOf(dsv, '/v1/responses')).toHaveProperty('reasoning');
  });
});

describe('model advertisement', () => {
  it('injects the metadata the hub requires', () => {
    const patched = patchModelsPayload(configFor('tensorfold-glm'), {
      data: [{ id: 'model-x', object: 'model' }],
    }) as { data: Record<string, unknown>[] };
    expect(patched.data[0]).toMatchObject({
      id: 'model-x', max_model_len: 131072, input_modalities: ['text', 'image'],
      capabilities: { supports: { input_images: true, input_images_by_endpoint: { '/chat/completions': true, '/responses': true } } },
    });
  });

  it('refuses to advertise a model whose context length is undeclared', () => {
    expect(() => patchModelsPayload(configFor('tensorfold-glm'), { data: [{ id: 'other' }] }))
      .toThrow(/undeclared context length/);
  });
});

describe('Codex Responses dialect', () => {
  const glm = COMPAT_PROFILES['tensorfold-glm'];

  it('flattens namespace tools and wraps custom tools, then reverses both', () => {
    const map = createDialectMap();
    const adapted = adaptResponsesRequest(glm, {
      model: 'GLM-5.3-Flash-EXL3',
      tools: [
        { type: 'namespace', name: 'mcp__x', description: 'group', tools: [{ type: 'function', name: 'query', description: 'ask' }] },
        { type: 'custom', name: 'apply_patch', description: 'patch' },
        { type: 'web_search', search_context_size: 'low' },
        { type: 'web_search_preview' },
      ],
      input: [{ type: 'custom_tool_call', call_id: 'c1', name: 'apply_patch', input: '*** Add File: a\n+1\n' }],
    }, map);
    const tools = adapted.tools as Record<string, unknown>[];
    expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({ type: 'function', description: 'Original tool: mcp__x.query\ngroup\nask' });
    expect(tools[0].name).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(tools[1]).toMatchObject({ type: 'function', name: 'apply_patch', parameters: { properties: { input: { type: 'string' } } } });
    expect((adapted.input as Record<string, unknown>[])[0]).toMatchObject({
      type: 'function_call', arguments: '{"input":"*** Add File: a\\n+1\\n"}',
    });

    const result = adaptResponsesResult({ output: [
      { type: 'function_call', name: tools[0].name, arguments: '{"q":"1"}' },
      { type: 'function_call', name: 'apply_patch', arguments: '{"input":"*** Add File: a\\n+1\\n"}' },
    ] }, map) as { output: Record<string, unknown>[] };
    expect(result.output[0]).toMatchObject({ namespace: 'mcp__x', name: 'query' });
    expect(result.output[1]).toMatchObject({ type: 'custom_tool_call', input: '*** Add File: a\n+1\n' });
  });

  it('drops hosted search before forwarding to either engine', async () => {
    const received: unknown[] = [];
    const upstream = createServer(async (request, response) => {
      if (request.method !== 'POST') { response.writeHead(404).end(); return; }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      received.push(JSON.parse(Buffer.concat(chunks).toString()));
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ output: [] }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    try {
      for (const profile of ['strata', 'tensorfold-glm']) {
        const server = createCompatServer(configFor(profile, (upstream.address() as { port: number }).port));
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        try {
          const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1/responses`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'model-x', input: 'hello', tools: [{ type: 'web_search', search_context_size: 'low' }] }),
          });
          expect(response.status).toBe(200);
          if (profile === 'tensorfold-glm') {
            const rejected = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1/responses`, {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ tools: [{ type: 'computer_use_preview' }] }),
            });
            expect(rejected.status).toBe(400);
            expect(await rejected.json()).toMatchObject({ error: { type: 'invalid_request_error' } });
          }
        } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
      }
      for (const body of received) expect(body).toMatchObject({ tools: [] });
      expect(received).toHaveLength(2);
    } finally { await new Promise<void>((resolve) => upstream.close(() => resolve())); }
  });

  it('maps both spellings of every declared endpoint and 404s the rest', async () => {
    // An unreachable upstream answers 502, which proves the route was mapped.
    const glm = configFromEnv({
      COMPAT_PROFILE: 'tensorfold-glm', UPSTREAM_PORT: '1', LISTEN_PORT: '0',
      GLM_MODEL_CONTEXT_LENGTHS: '{"GLM-5.3-Flash-EXL3":1048576}',
      GLM_IMAGE_INPUT_MODEL_IDS: '["GLM-5.3-Flash-EXL3"]',
    });
    expect(await routeStatuses(glm, '/responses')).toEqual([502, 502]);
    expect(await routeStatuses(glm, '/chat/completions')).toEqual([502, 502]);
    expect(await routeStatuses(glm, '/messages')).toEqual([404, 404]);
  });

  it('swallows custom-call deltas and emits one input.done event', () => {
    const map = createDialectMap();
    adaptResponsesRequest(glm, { tools: [{ type: 'custom', name: 'apply_patch' }] }, map);
    expect(adaptSseEvent('response.output_item.added', JSON.stringify({
      type: 'response.output_item.added', item: { type: 'function_call', id: 'i1', name: 'apply_patch' },
    }), map)).toHaveLength(1);
    expect(adaptSseEvent('response.function_call_arguments.delta', JSON.stringify({ item_id: 'i1', delta: '{"input": "' }), map)).toEqual([]);
    expect(adaptSseEvent('response.function_call_arguments.done', JSON.stringify({
      type: 'response.function_call_arguments.done', item_id: 'i1', arguments: '{"input":"hi"}', sequence_number: 7,
    }), map).map(([name, data]) => [name, JSON.parse(data).input ?? JSON.parse(data).delta])).toEqual([
      ['response.custom_tool_call_input.delta', 'hi'], ['response.custom_tool_call_input.done', 'hi'],
    ]);
  });

  it('keeps native tools untouched for the strata profile', () => {
    const map = createDialectMap();
    const tools = [
      { type: 'namespace', name: 'mcp__x', tools: [{ type: 'function', name: 'query' }] },
      { type: 'custom', name: 'apply_patch' },
      { type: 'web_search' },
    ];
    expect(adaptResponsesRequest(COMPAT_PROFILES.strata, { tools }, map).tools).toEqual(tools.slice(0, 2));
    expect(map.namespaces.size).toBe(0);
    expect(map.customNames.size).toBe(0);
  });
});

describe('unified metrics and independent health', () => {
  it('samples every second independently of clients and returns the 60-second peak', async () => {
    let calls = 0;
    const upstream = createServer((_request, response) => {
      calls++; response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ engine: {}, live: { state: 'generating', tok_s: calls === 1 ? 80 : 40 } }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const server = createCompatServer(configFor('strata', (upstream.address() as { port: number }).port));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await new Promise((resolve) => setTimeout(resolve, 1150));
      const body = await (await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/metrics`)).json();
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(body).toMatchObject({ version: 1, backend: 'strata',
        decode: { tokens_per_second: 40, peak_60_seconds: 80, basis: 'sliding-window' } });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('samples TensorFold metrics while health remains independent', async () => {
    let metricsAvailable = true;
    const upstream = createServer((request, response) => {
      if (request.url === '/metrics') {
        response.writeHead(metricsAvailable ? 200 : 503);
        response.end('tensorfold:requests_running 1\ntensorfold:generation_tokens_total 20\n');
      } else {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ status: 'ok', backend: 'cuda' }));
      }
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const server = createCompatServer(configFor('tensorfold-qwen38', (upstream.address() as { port: number }).port));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      let snapshot;
      for (let n = 0; n < 30; n++) {
        const response = await fetch(`${origin}/metrics`);
        if (response.ok) { snapshot = await response.json(); break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(snapshot).toMatchObject({ version: 1, backend: 'tensorfold', running: 1,
        decode: { tokens_per_second: null, peak_60_seconds: null } });
      metricsAvailable = false;
      await new Promise((resolve) => setTimeout(resolve, 1150));
      expect((await fetch(`${origin}/metrics`)).status).toBe(503);
      expect(await (await fetch(`${origin}/health`)).json()).toEqual({ status: 'ok', backend: 'cuda' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});

describe('standard Messages request consumption', () => {
  // The hub sends the Anthropic-native off value; an endpoint that cannot
  // consume it drops it so the engine keeps its own default. A thinking value
  // the engine does understand, such as a budget, must survive.
  it.each([
    ['tensorfold-dsv41', { type: 'disabled' }, undefined],
    ['tensorfold-dsv41', { type: 'enabled', budget_tokens: 2048 }, { type: 'enabled', budget_tokens: 2048 }],
    ['strata', { type: 'disabled' }, { type: 'disabled' }],
  ])('%s keeps the standard shape it declares', (profileId, thinking, expected) => {
    const body = adaptMessagesRequest(resolveProfile(profileId), { model: 'model-x', thinking });
    expect(body.thinking).toEqual(expected);
  });
});
