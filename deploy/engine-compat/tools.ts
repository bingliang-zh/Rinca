/** Reversible Responses tool dialect boundary; never executes client tools. */
type Json = Record<string, unknown>;
const object = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);
const isSearch = (value: unknown): boolean => typeof value === 'string' && (value === 'web_search' || value.startsWith('web_search_'));

/** Hosted search is executed by Codex through Hub standalone search, not engines. */
export function dropHostedSearch(request: Json): Json {
  const filter = (raw: unknown, depth = 0): unknown[] => {
    if (depth > 16) throw new ToolRequestError('Tool namespace nesting exceeds 16 levels');
    if (!object(raw)) return [raw];
    if (isSearch(raw.type)) return [];
    if (raw.type === 'namespace' && Array.isArray(raw.tools)) {
      const tools = raw.tools.flatMap(child => filter(child, depth + 1));
      return tools.length ? [{ ...raw, tools }] : [];
    }
    return [raw];
  };
  const body = { ...request };
  if (Array.isArray(body.tools)) body.tools = body.tools.flatMap(raw => filter(raw));
  if (object(body.tool_choice)) {
    const choice = body.tool_choice;
    if (isSearch(choice.type)) body.tool_choice = 'auto';
    else if (choice.type === 'allowed_tools' && Array.isArray(choice.tools)) {
      const tools = choice.tools.flatMap(raw => filter(raw));
      body.tool_choice = tools.length ? { ...choice, tools } : 'auto';
    }
  }
  if (Array.isArray(body.tools) && body.tools.length === 0 && body.tool_choice === 'required') body.tool_choice = 'auto';
  return body;
}
export class ToolRequestError extends Error {
  readonly status = 400;
}
export interface DialectMap {
  namespaces: Map<string, [string, string]>;
  names: Map<string, string>;
  customNames: Set<string>;
  callNames: Map<string, string>;
  nextSequence: number;
  publicOptions: Json;
  translated: boolean;
}
export const createDialectMap = (): DialectMap => ({ namespaces: new Map(), names: new Map(), customNames: new Set(), callNames: new Map(), nextSequence: 0, publicOptions: {}, translated: false });
function fail(message: string): never { throw new ToolRequestError(message); }
function identity(name: string, namespace?: string): string { return JSON.stringify([namespace ?? null, name]); }
function internalName(name: string, namespace?: string): string {
  const wire = namespace ? `${namespace.split('.').join('__')}__${name}` : name;
  if (!/^[A-Za-z0-9_-]+$/.test(wire)) fail(`Invalid engine tool name: ${wire}`);
  return wire;
}
function register(map: DialectMap, name: string, namespace?: string, custom = false): string {
  const wire = internalName(name, namespace);
  const previous = map.names.get(wire), split = map.namespaces.get(wire);
  if (previous !== undefined && (previous !== name || split?.[0] !== namespace)) fail('Tool name mapping collision');
  map.names.set(wire, name);
  if (namespace) map.namespaces.set(wire, [namespace, name]);
  if (custom) map.customNames.add(wire);
  return wire;
}
function inputString(value: unknown): string {
  if (typeof value !== 'string') fail('Custom tool input must be a string');
  return value;
}
function decodeInput(value: unknown): string {
  if (typeof value === 'string') {
    try { const parsed: unknown = JSON.parse(value); if (object(parsed) && typeof parsed.input === 'string') return parsed.input; } catch { /* Report invalid engine output below. */ }
  }
  throw new Error('Invalid custom tool input envelope from engine');
}
export function adaptFunctionOnlyResponses(request: Json, map: DialectMap): Json {
  map.translated = true;
  const body = { ...request }, declared = new Set<string>();
  for (const key of ['tools','tool_choice','parallel_tool_calls']) if (request[key] !== undefined) map.publicOptions[key] = structuredClone(request[key]);
  const flatten = (raw: unknown, parents: string[] = [], descriptions: string[] = []): Json[] => {
    if (!object(raw)) fail('Each tool must be an object');
    const tool = raw;
    if (parents.length > 16) fail('Tool namespace nesting exceeds 16 levels');
    if (tool.type === 'namespace') {
      if (typeof tool.name !== 'string' || !tool.name || !Array.isArray(tool.tools)) fail('Invalid namespace tool');
      return tool.tools.flatMap(child => flatten(child, [...parents, tool.name as string], [...descriptions, String(tool.description ?? '')]));
    }
    if (!['function','custom'].includes(String(tool.type))) fail(`Unsupported tool type: ${String(tool.type)}`);
    if (typeof tool.name !== 'string' || !tool.name) fail('Tool name must be a non-empty string');
    const namespace = parents.length ? parents.join('.') : undefined, key = identity(tool.name, namespace);
    if (declared.has(key)) fail(`Duplicate tool: ${tool.name}`);
    declared.add(key);
    const name = register(map, tool.name, namespace, tool.type === 'custom');
    const originalName = namespace ? `${namespace}.${tool.name}` : tool.name;
    const description = [name !== tool.name ? `Original tool: ${originalName}` : '', ...descriptions, tool.description].filter(Boolean).join('\n');
    if (tool.type === 'function') return [{ ...tool, name, ...(description ? { description } : {}) }];
    if (Object.keys(tool).some(key => !['type','name','description','format'].includes(key) && tool[key] != null)) fail('Unsupported custom tool option');
    return [{ type: 'function', name, description: description + (tool.format ? `\nRequired input format (apply to the input string): ${JSON.stringify(tool.format)}` : ''),
      parameters: { type: 'object', properties: { input: { type: 'string', description: 'The exact free-form input for this tool.' } }, required: ['input'], additionalProperties: false } }];
  };
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) fail('tools must be an array');
    body.tools = body.tools.flatMap(raw => flatten(raw));
  }
  if (Array.isArray(body.input)) body.input = body.input.map(raw => {
    if (!object(raw)) return raw;
    // Codex injects goal context independently of any tool invocation.
    if (raw.type === 'function_call_output' && raw.namespace === 'agent' && raw.name === 'goal_objective'
      && raw.call_id === undefined && typeof raw.output === 'string') {
      return { type: 'message', role: 'user', content: [{ type: 'input_text', text: raw.output }] };
    }
    if (raw.type === 'custom_tool_call_output') return { ...raw, type: 'function_call_output' };
    if (!['function_call','custom_tool_call'].includes(String(raw.type))) {
      if (typeof raw.type === 'string' && /_call(?:_output)?$/.test(raw.type) && raw.type !== 'function_call_output') fail(`Unsupported history tool type: ${raw.type}`);
      return raw;
    }
    if (typeof raw.name !== 'string') fail('Tool call name is required');
    const { namespace, input, ...rest } = raw;
    const name = register(map, raw.name, typeof namespace === 'string' ? namespace : undefined, raw.type === 'custom_tool_call');
    return raw.type === 'custom_tool_call' ? { ...rest, type: 'function_call', name, arguments: JSON.stringify({ input: inputString(input) }) } : { ...rest, name };
  });
  const adaptChoice = (raw: unknown): Json => {
    if (!object(raw)) fail('Invalid tool_choice');
    if (raw.type === 'allowed_tools') {
      if (!Array.isArray(raw.tools) || !['auto','required'].includes(String(raw.mode))) fail('Invalid allowed_tools choice');
      return { ...raw, tools: raw.tools.map(adaptChoice) };
    }
    if (!['function','custom'].includes(String(raw.type)) || typeof raw.name !== 'string') fail('Unsupported tool_choice');
    const namespace = typeof raw.namespace === 'string' ? raw.namespace : undefined;
    if (!declared.has(identity(raw.name, namespace))) fail(`tool_choice references undeclared tool: ${raw.name}`);
    const { namespace: _, ...rest } = raw;
    return { ...rest, type: 'function', name: internalName(raw.name, namespace) };
  };
  if (object(body.tool_choice)) body.tool_choice = adaptChoice(body.tool_choice);
  else if (body.tool_choice !== undefined && !['auto','none','required'].includes(String(body.tool_choice))) fail('Invalid tool_choice');
  return body;
}
function outputItem(raw: unknown, map: DialectMap, partial = false): unknown {
  if (!object(raw) || raw.type !== 'function_call' || typeof raw.name !== 'string') return raw;
  let item = { ...raw };
  if (map.translated && !map.names.has(raw.name)) throw new Error('Engine returned an undeclared function call');
  if (map.customNames.has(raw.name)) {
    const { arguments: args, ...rest } = item;
    item = { ...rest, type: 'custom_tool_call', input: partial ? '' : decodeInput(args) };
  }
  const split = map.namespaces.get(raw.name);
  if (split) { item.namespace = split[0]; item.name = split[1]; }
  else if (map.names.has(raw.name)) item.name = map.names.get(raw.name);
  return item;
}
export function adaptResponsesResult(payload: Json, map: DialectMap): Json {
  const result: Json = Array.isArray(payload.output) ? { ...payload, output: payload.output.map(item => outputItem(item, map)) } : { ...payload };
  for (const [key,value] of Object.entries(map.publicOptions)) if (key in result) result[key] = value;
  return result;
}
function translateSseEvent(eventName: string, data: string, map: DialectMap): Array<[string,string]> {
  if (!data || data === '[DONE]') return [[eventName,data]];
  let event: Json; try { event = JSON.parse(data) as Json; } catch { return [[eventName,data]]; }
  const name = eventName || String(event.type ?? '');
  if (name === 'response.output_item.added' || name === 'response.output_item.done') {
    if (object(event.item) && event.item.type === 'function_call' && typeof event.item.name === 'string' && typeof event.item.id === 'string') map.callNames.set(event.item.id,event.item.name);
    if (event.item !== undefined) event.item = outputItem(event.item,map,name.endsWith('.added'));
  } else if (name === 'response.function_call_arguments.delta' || name === 'response.function_call_arguments.done') {
    const call = map.callNames.get(String(event.item_id ?? ''));
    if (!call || !map.customNames.has(call)) return [[eventName,data]];
    if (name.endsWith('.delta')) return [];
    const { arguments: args, ...coordinates } = event, input = decodeInput(args);
    const delta = { ...coordinates, type: 'response.custom_tool_call_input.delta', delta: input };
    const done = { ...coordinates, type: 'response.custom_tool_call_input.done', input };
    return [[String(delta.type),JSON.stringify(delta)],[String(done.type),JSON.stringify(done)]];
  } else if (object(event.response)) event.response = adaptResponsesResult(event.response,map);
  return [[String(event.type ?? name),JSON.stringify(event)]];
}

/** Filtering and expanding events requires a fresh monotonic public sequence. */
export function adaptSseEvent(eventName: string, data: string, map: DialectMap): Array<[string,string]> {
  if (!map.translated) return [[eventName,data]];
  return translateSseEvent(eventName,data,map).map(([name,text]) => {
    if (!text || text === '[DONE]') return [name,text];
    let event: Json; try { event = JSON.parse(text) as Json; } catch { return [name,text]; }
    return [name,JSON.stringify({ ...event, sequence_number: map.nextSequence++ })];
  });
}
