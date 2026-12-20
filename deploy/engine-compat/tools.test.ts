import { describe, expect, it } from 'vitest';
import { adaptFunctionOnlyResponses, adaptResponsesResult, adaptSseEvent, createDialectMap, dropHostedSearch } from './tools';

describe('function-only tool boundary', () => {
  it('preserves standalone Codex goal context as text without rewriting other tool results', () => {
    const goal = { type: 'function_call_output', namespace: 'agent', name: 'goal_objective', output: 'Verify the build.' };
    const paired = { ...goal, call_id: 'call-1' };
    const unrelated = { ...goal, name: 'other' };
    expect(adaptFunctionOnlyResponses({ input: [paired, goal, unrelated] }, createDialectMap()).input).toEqual([
      paired, { type: 'message', role: 'user', content: [{ type: 'input_text', text: goal.output }] }, unrelated,
    ]);
  });

  it('round-trips nested tools, history, custom formats and allowed choices without mutation', () => {
    const map = createDialectMap();
    const request = {
      tools: [{ type: 'namespace', name: 'outer', tools: [{ type: 'namespace', name: 'inner', tools: [
        { type: 'custom', name: 'patch', format: { type: 'grammar', syntax: 'lark', definition: 'start: "ok"' } },
      ] }] }, { type: 'function', name: 'outer_inner_patch', parameters: { type: 'object' } }],
      input: [{ type: 'custom_tool_call', call_id: 'c1', namespace: 'outer.inner', name: 'patch', input: 'ok' },
        { type: 'custom_tool_call_output', call_id: 'c1', output: 'done' }],
      tool_choice: { type: 'allowed_tools', mode: 'required', tools: [{ type: 'custom', namespace: 'outer.inner', name: 'patch' }] },
    };
    const original = structuredClone(request);
    const adapted = adaptFunctionOnlyResponses(request, map);
    const tools = adapted.tools as Record<string, unknown>[];
    expect(tools.map(tool => tool.name)).toEqual(['outer__inner__patch', 'outer_inner_patch']);
    for (const tool of tools) expect(tool.name).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(tools[0].description).toContain('start:');
    expect(adapted.input).toEqual([
      { type: 'function_call', call_id: 'c1', name: tools[0].name, arguments: '{"input":"ok"}' },
      { type: 'function_call_output', call_id: 'c1', output: 'done' },
    ]);
    expect(adapted.tool_choice).toMatchObject({ tools: [{ type: 'function', name: tools[0].name }] });
    const item = { type: 'function_call', id: 'i1', name: tools[0].name, arguments: '{"input":"ok"}' };
    expect(adaptResponsesResult({ output: [item], tools: adapted.tools }, map)).toMatchObject({
      output: [{ type: 'custom_tool_call', namespace: 'outer.inner', name: 'patch', input: 'ok' }], tools: request.tools,
    });
    const added = adaptSseEvent('response.output_item.added', JSON.stringify({ type: 'response.output_item.added', item }), map);
    expect(JSON.parse(added[0][1]).item).toMatchObject({ type: 'custom_tool_call', input: '', namespace: 'outer.inner' });
    expect(request).toEqual(original);
  });

  it('keeps standalone search distinguishable from connector tools and reverses its call', () => {
    const map = createDialectMap();
    const search = { type: 'function', name: 'run', description: 'Search the web.',
      parameters: { type: 'object', properties: { search_query: { type: 'array', items: { type: 'object' } } } } };
    const request = { tools: [
      { type: 'namespace', name: 'mcp__codex_apps__pets', tools: [{ type: 'function', name: '_adopt',
        parameters: { type: 'object', required: ['shared_pet_id'], properties: { shared_pet_id: { type: 'string' } } } }] },
      { type: 'namespace', name: 'web', tools: [search] },
    ], tool_choice: { type: 'function', namespace: 'web', name: 'run' } };
    const adapted = adaptFunctionOnlyResponses(request, map);
    const [pet, web] = adapted.tools as Record<string, unknown>[];
    expect(web.name).toBe('web__run');
    expect(web.description).toContain('web.run');
    expect(web.parameters).toEqual(search.parameters);
    expect(pet.name).toBe('mcp__codex_apps__pets___adopt');
    expect(pet.description).toContain('mcp__codex_apps__pets._adopt');
    expect(web.name).not.toBe(pet.name);
    expect(adapted.tool_choice).toMatchObject({ name: web.name });
    const args = '{"search_query":[{"q":"Hawaii weather"}]}';
    const item = { type: 'function_call', call_id: 'search-1', name: web.name, arguments: args };
    const expected = { namespace: 'web', name: 'run', arguments: args };
    expect(adaptResponsesResult({ output: [item] }, map)).toMatchObject({ output: [expected] });
    const event = adaptSseEvent('response.output_item.done', JSON.stringify({ type: 'response.output_item.done', item }), map);
    expect(JSON.parse(event[0][1]).item).toMatchObject(expected);
    const next = adaptFunctionOnlyResponses({ ...request, input: [{ ...item, namespace: 'web', name: 'run' }] }, createDialectMap());
    expect(next.input).toEqual([item]);
  });

  it('drops hosted search choices without leaving a required empty tool set', () => {
    expect(dropHostedSearch({ tools: [{ type: 'web_search_preview_2025_03_11' }], tool_choice: 'required' }))
      .toEqual({ tools: [], tool_choice: 'auto' });
    expect(dropHostedSearch({ tool_choice: { type: 'web_search' } }).tool_choice).toBe('auto');
    const request = { tools: [{ type: 'function', name: 'keep' }, { type: 'web_search' }],
      tool_choice: { type: 'allowed_tools', mode: 'required', tools: [{ type: 'function', name: 'keep' }, { type: 'web_search' }] } };
    expect(dropHostedSearch(request)).toMatchObject({ tools: [{ name: 'keep' }], tool_choice: { tools: [{ name: 'keep' }] } });
    expect(request.tools).toHaveLength(2);
  });

  it('rejects invalid names and flattening collisions instead of inventing aliases', () => {
    const adapt = (tools: unknown[]) => adaptFunctionOnlyResponses({ tools }, createDialectMap());
    expect(() => adapt([{ type: 'function', name: 'invalid.name' }])).toThrow('Invalid engine tool name');
    const name = '_execute_document_command', namespace = 'mcp__codex_apps__codex_document_control';
    expect(adapt([{ type: 'namespace', name: namespace, tools: [{ type: 'function', name }] }]).tools)
      .toMatchObject([{ name: `${namespace}__${name}` }]);
    expect(() => adapt([
      { type: 'function', name: 'web__run' },
      { type: 'namespace', name: 'web', tools: [{ type: 'function', name: 'run' }] },
    ])).toThrow('Tool name mapping collision');
  });

  it('rejects unsupported hosted capabilities rather than pretending they are functions', () => {
    expect(() => adaptFunctionOnlyResponses({ tools: [{ type: 'computer_use_preview' }] }, createDialectMap()))
      .toThrow('Unsupported tool type');
    const map = createDialectMap();
    adaptFunctionOnlyResponses({ tools: [{ type: 'custom', name: 'patch' }] }, map);
    expect(() => adaptResponsesResult({ output: [{ type: 'function_call', name: 'patch', arguments: '{}' }] }, map))
      .toThrow('Invalid custom tool input envelope');
  });
});
