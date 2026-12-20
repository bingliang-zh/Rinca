import { expect, it } from 'vitest';
import {
  createApiKey,
  realFetch,
  setCodexCredentials,
  startApp,
  state,
} from './serverForwardingHarness';

  it('forwards unscoped self-host responses to the native responses route without mapping', async () => {
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/v1/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemma-3',
        input: 'hi',
        reasoning: { effort: 'low' },
        stream: false,
      }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ model: 'gemma-3' });
    expect(state.lastUpstreamPath).toBe('/v1/responses');
    expect(state.lastUpstreamBody).toEqual({
      model: 'gemma-3',
      input: 'hi',
      reasoning: { effort: 'low' },
      stream: false,
    });
  });

  it('forwards provider-scoped self-host responses to the native responses route without mapping', async () => {
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/self-host/v1/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemma-3',
        input: [{ role: 'user', content: 'hi' }],
        output_config: { reasoning_effort: 'medium' },
        stream: false,
      }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ model: 'gemma-3' });
    expect(state.lastUpstreamPath).toBe('/v1/responses');
    expect(state.lastUpstreamBody).toEqual({
      model: 'gemma-3',
      input: [{ role: 'user', content: 'hi' }],
      output_config: { reasoning_effort: 'medium' },
      stream: false,
    });

    const { getDb } = await import('../src/db');
    const row = getDb().prepare(`
      SELECT provider, public_path AS publicPath, upstream_path AS upstreamPath
      FROM requests
      ORDER BY timestamp DESC
      LIMIT 1
    `).get() as any;
    expect(row).toEqual({
      provider: 'self-host',
      publicPath: '/api/self-host/v1/responses',
      upstreamPath: '/responses',
    });
  });

  it('removes reasoning items and strips encrypted_content from self-host responses input', async () => {
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/self-host/v1/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemma-3',
        input: [
          {
            type: 'reasoning',
            id: 'rs_test',
            summary: [{ type: 'summary_text', text: 'planned' }],
            content: [{ type: 'reasoning_text', text: 'planned' }],
            status: 'completed',
            encrypted_content: 'gAAAAABfakeblob',
          },
          { type: 'compaction', summary: [{ type: 'summary_text', text: 'c' }], encrypted_content: 'gAAAAABcompacted' },
          { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Say hi' }] },
          'plain-string-item',
        ],
        stream: false,
      }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ model: 'gemma-3' });
    expect(state.lastUpstreamPath).toBe('/v1/responses');
    expect(state.lastUpstreamBody.input).toEqual([
      { type: 'compaction', summary: [{ type: 'summary_text', text: 'c' }] },
      { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Say hi' }] },
      'plain-string-item',
    ]);
  });

  it('leaves self-host responses input untouched when no encrypted_content is present', async () => {
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/v1/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemma-3',
        input: [
          { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'exec', arguments: 'ls' },
          { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Say hi' }] },
        ],
        stream: false,
      }),
    });

    expect(res.status).toBe(200);
    expect(state.lastUpstreamPath).toBe('/v1/responses');
    expect(state.lastUpstreamBody.input).toEqual([
      { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'exec', arguments: 'ls' },
      { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Say hi' }] },
    ]);
  });

  it('normalizes Codex developer messages for the self-host Responses adapter', async () => {
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/self-host/v1/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemma-3',
        input: [
          { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Be concise.' }] },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Reply OK.' }] },
        ],
        stream: true,
      }),
    });

    expect(res.status).toBe(200);
    const responseText = await res.text();
    expect(responseText).toContain('response.completed');
    expect(state.lastUpstreamPath).toBe('/v1/responses');
    expect(state.lastUpstreamBody.input).toEqual([
      { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'Be concise.' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Reply OK.' }] },
    ]);
  });

  it('replays a mid-session model switch conversation to self-host after removing reasoning and mapping custom tools', async () => {
    const key = await createApiKey();
    await startApp();

    // Mirrors the failing Codex session: an OpenAI model answered a tool-use
    // turn first, then the conversation continues on a self-host vLLM model
    // and the client re-sends the whole input, sealed encrypted reasoning
    // blob included.
    const res = await realFetch(`${state.appBaseUrl}/api/v1/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemma-3',
        instructions: 'You are Codex, a coding agent.',
        tools: [
          { type: 'custom', name: 'exec', description: 'exec a command', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
          { type: 'function', name: 'search_web', description: 'search', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
        ],
        input: [
          { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<skills>\nRun commands when asked.\n</skills>' }] },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'What is the weather in Kigali?' }] },
          {
            type: 'reasoning',
            id: 'rs_1',
            summary: [{ type: 'summary_text', text: 'Call the local weather service.' }],
            content: [{ type: 'reasoning_text', text: 'I should exec a weather lookup first.' }],
            status: 'completed',
            encrypted_content: 'gAAAAABsealedblobfrommintingendpoint',
          },
          { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_N0D8naZ', name: 'exec', input: 'curl -s https://wttr.in/Kigali?format=3' },
          { type: 'custom_tool_call_output', call_id: 'call_N0D8naZ', output: 'Kigali: partly cloudy, +24C' },
          { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Partly cloudy, 24C.' }] },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Reply with exactly one line: turn2-done. No tools.' }] },
        ],
        stream: false,
      }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ model: 'gemma-3' });
    expect(state.lastUpstreamPath).toBe('/v1/responses');
    // The leading developer message is folded into the instructions slot
    // and the sealed reasoning item is dropped before dispatch.
    expect(state.lastUpstreamBody.instructions).toBe('You are Codex, a coding agent.\n\n<skills>\nRun commands when asked.\n</skills>');
    // The custom tool pair is re-shape-cast to the native function pair;
    // tools and every other input item pass through untouched.
    expect(state.lastUpstreamBody.tools).toHaveLength(2);
    expect(state.lastUpstreamBody.input).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'What is the weather in Kigali?' }] },
      { type: 'function_call', id: 'ctc_1', call_id: 'call_N0D8naZ', name: 'exec', arguments: 'curl -s https://wttr.in/Kigali?format=3' },
      { type: 'function_call_output', call_id: 'call_N0D8naZ', output: 'Kigali: partly cloudy, +24C' },
      { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Partly cloudy, 24C.' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Reply with exactly one line: turn2-done. No tools.' }] },
    ]);
  });

  it('replays a self-host leg back to OpenAI Codex after normalizing local reasoning and tool outputs', async () => {
    delete process.env.SELF_HOST_BASE_URL;
    process.env.OPENAI_CODEX_BASE_URL = `${state.upstreamBaseUrl}/v1`;
    setCodexCredentials({ Authorization: 'Bearer codex-access-token' });
    const key = await createApiKey();
    await startApp();

    // Mirrors the failing Codex session 01a0a553: turn 1 on OpenAI (sealed
    // encrypted reasoning), turn 2 on the self-host vLLM model (local
    // reasoning shape with content + summary, and a tool output whose
    // `output` field is a native content array), plus a tool screenshot; then
    // the client re-sends the whole input back on the routed gpt model.
    const res = await realFetch(`${state.appBaseUrl}/api/openai-codex/v1/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-5.4',
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'What is the weather in Hangzhou?' }] },
          { type: 'reasoning', id: 'rs_openai_1', summary: [], encrypted_content: 'gAAAAABsealedblobfromopenai' },
          { type: 'function_call', id: 'fc_1', call_id: 'call_oh_1', name: 'js', arguments: 'fetch weather' },
          { type: 'function_call_output', id: 'fco_1', call_id: 'call_oh_1', output: 'Hangzhou: partly cloudy, 23C' },
          { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Partly cloudy, 23C.' }] },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'And in Suzhou?' }] },
          { type: 'reasoning', id: 'rs_local_1', summary: [], content: [{ type: 'reasoning_text', text: 'The user is asking about Suzhou. Let me check wttr.in or Google.' }] },
          { type: 'function_call', id: 'fc_2', call_id: 'call_oh_2', name: 'js', arguments: 'search suzhou weather' },
          { type: 'function_call_output', id: 'fco_2', call_id: 'call_oh_2', output: [{ type: 'input_text', text: 'Wall time: 2.51s' }, { type: 'input_text', text: 'Suzhou: sunny, 23C' }, { type: 'input_image', image_url: 'data:image/png;base64,cGl4ZWxz', detail: 'high' }] },
          { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Sunny, 23C.' }] },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'How about Honolulu?' }] },
        ],
        stream: false,
      }),
    });

    expect(res.status).toBe(200);
    expect(state.lastUpstreamPath).toBe('/v1/responses');
    const input = state.lastUpstreamBody.input;
    // The OpenAI-minted sealed reasoning item is replayed verbatim: the
    // encrypted payload is the only replayable content for it.
    expect(input[1]).toEqual(
      expect.objectContaining({ type: 'reasoning', id: 'rs_openai_1', encrypted_content: 'gAAAAABsealedblobfromopenai' }),
    );
    expect(input[1]).not.toHaveProperty('content');
    // The local-model reasoning item keeps identity and summary but loses
    // the content array the OpenAI input schema rejects.
    expect(input[6]).toEqual(
      expect.objectContaining({ type: 'reasoning', id: 'rs_local_1', summary: [] }),
    );
    expect(input[6]).not.toHaveProperty('content');
    // Native multimodal outputs and native strings stay unchanged.
    expect(input[3]).toEqual(
      expect.objectContaining({ type: 'function_call_output', call_id: 'call_oh_1', output: 'Hangzhou: partly cloudy, 23C' }),
    );
    expect(input[8]).toEqual(
      expect.objectContaining({
        type: 'function_call_output',
        call_id: 'call_oh_2',
        output: [{ type: 'input_text', text: 'Wall time: 2.51s' }, { type: 'input_text', text: 'Suzhou: sunny, 23C' }, { type: 'input_image', image_url: 'data:image/png;base64,cGl4ZWxz', detail: 'high' }],
      }),
    );
  });

  it('leaves a clean OpenAI Codex transcript untouched', async () => {
    delete process.env.SELF_HOST_BASE_URL;
    process.env.OPENAI_CODEX_BASE_URL = `${state.upstreamBaseUrl}/v1`;
    setCodexCredentials({ Authorization: 'Bearer codex-access-token' });
    const key = await createApiKey();
    await startApp();

    const before = {
      model: 'gpt-5.4',
      input: [
        { type: 'message', role: 'user', content: 'hi' },
        { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'gAAAAAB' },
        { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'exec', arguments: 'ls' },
        { type: 'function_call_output', id: 'fco_1', call_id: 'call_1', output: 'file.txt' },
      ],
      stream: false,
    };

    const res = await realFetch(`${state.appBaseUrl}/api/openai-codex/v1/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(before),
    });

    expect(res.status).toBe(200);
    // No affected items: the hop must forward byte-identical input.
    expect(state.lastUpstreamBody.input).toEqual(before.input);
  });

