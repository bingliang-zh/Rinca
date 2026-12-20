/** Real Pi SDK tool-loop regression: search never changes the native API. */
import { createServer } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PiAgentSessionRuntime } from '../src/agentSession.js';
import { createPiRuntimeAdapter } from '../src/piAdapter.js';
import { SearchPolicySession } from '../src/policy.js';
import { WEB_SEARCH_TOOL } from '../src/turnDriver.js';
import { createFakeSearxng } from './helpers/fakeVllm.js';
import type { AgentApiEndpoint, TurnEvent } from '../src/contract.js';

const originalSearch = process.env.SEARXNG_BASE_URL;
afterEach(() => {
  if (originalSearch === undefined) delete process.env.SEARXNG_BASE_URL;
  else process.env.SEARXNG_BASE_URL = originalSearch;
});

describe('native search model requests', () => {
  let configDir: string;
  const originalDir = process.env.PI_CODING_AGENT_DIR;
  beforeAll(() => {
    configDir = mkdtempSync(join(tmpdir(), 'hub-native-search-'));
    writeFileSync(join(configDir, 'web-search.json'), JSON.stringify({ searchProvider: 'searxng', provider: 'searxng', workflow: 'none', tools: { webSearch: { enabled: true }, fetchContent: { enabled: false }, sourceCheck: { enabled: false }, getSearchContent: { enabled: false } }, ssrf: { allowRanges: ['127.0.0.0/8'] } }));
    process.env.PI_CODING_AGENT_DIR = configDir;
  });
  afterAll(() => {
    if (originalDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalDir;
    rmSync(configDir, { recursive: true, force: true });
  });

  it.each(['/chat/completions', '/responses', '/messages'] as const)('keeps %s for both rounds and preserves minimal effort', async apiEndpoint => {
    const search = await createFakeSearxng({ results: [{ url: 'https://example.com', title: 'Example', snippet: 'A result' }] });
    process.env.SEARXNG_BASE_URL = `http://127.0.0.1:${search.port}`;
    const requests: Array<{ path: string; body: Record<string, any> }> = [];
    const server = createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || '{}');
      requests.push({ path: req.url ?? '', body });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (type: string, value: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(value)}\n\n`);
      const first = requests.length === 1;
      const args = JSON.stringify({ query: 'native protocol regression' });
      if (apiEndpoint === '/responses') {
        const item = first
          ? { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'web_search', arguments: args, status: 'completed' }
          : { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Native search completed.', annotations: [] }] };
        const response = { id: 'resp_1', model: 'fixture', object: 'response', status: 'in_progress', output: [] };
        send('response.created', { type: 'response.created', response });
        send('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: first ? { ...item, arguments: '' } : { ...item, content: [] } });
        if (first) send('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_1', delta: args });
        else {
          send('response.content_part.added', { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
          send('response.output_text.delta', { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg_1', delta: 'Native search completed.' });
        }
        send('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item });
        send('response.completed', { type: 'response.completed', response: { ...response, status: 'completed', output: [item], usage: { input_tokens: 5, output_tokens: 4, total_tokens: 9 } } });
      } else if (apiEndpoint === '/messages') {
        send('message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'fixture', content: [], usage: { input_tokens: 5, output_tokens: 0 } } });
        send('content_block_start', { type: 'content_block_start', index: 0, content_block: first ? { type: 'tool_use', id: 'call_1', name: 'web_search', input: {} } : { type: 'text', text: '' } });
        send('content_block_delta', { type: 'content_block_delta', index: 0, delta: first ? { type: 'input_json_delta', partial_json: args } : { type: 'text_delta', text: 'Native search completed.' } });
        send('content_block_stop', { type: 'content_block_stop', index: 0 });
        send('message_delta', { type: 'message_delta', delta: { stop_reason: first ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } });
        send('message_stop', { type: 'message_stop' });
      } else {
        const chunk = { id: 'chat_1', object: 'chat.completion.chunk', created: 0, model: 'fixture' };
        res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: first ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'web_search', arguments: args } }] } : { content: 'Native search completed.' }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: first ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
      }
      res.end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address');
    const executor = new PiAgentSessionRuntime({ runtime: await createPiRuntimeAdapter(), policy: new SearchPolicySession() });
    const events: TurnEvent[] = [];
    try {
      const result = await executor.streamRound({
        endpoint: { baseUrl: `http://127.0.0.1:${address.port}/v1`, apiEndpoint: apiEndpoint as AgentApiEndpoint, apiKey: 'fixture-key', model: 'fixture', supportsImages: false },
        system: 'Be concise.', reasoning: 'minimal', messages: [{ role: 'user', content: 'Search for a fixture result.' }],
        tool: WEB_SEARCH_TOOL, signal: new AbortController().signal, emit: event => events.push(event),
      });
      expect(result, JSON.stringify({ result, events, requests })).toMatchObject({ status: 'ok' });
      // Anthropic requests now carry the messages beta flag in the path.
      const expectedPath = apiEndpoint === '/messages' ? '/v1/messages?beta=true' : `/v1${apiEndpoint}`;
      expect(requests.map(request => request.path)).toEqual([expectedPath, expectedPath]);
      expect(search.queries).toEqual(['native protocol regression']);
      expect(events.some(event => event.type === 'output_text.delta' && event.text.includes('Native search completed.'))).toBe(true);
      for (const { body } of requests) {
        const effort = apiEndpoint === '/responses' ? body.reasoning?.effort : apiEndpoint === '/messages' ? body.output_config?.effort : body.reasoning_effort;
        expect(effort).toBe('minimal');
      }
    } finally {
      await executor.dispose(); await search.close();
      await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
    }
  });
});
