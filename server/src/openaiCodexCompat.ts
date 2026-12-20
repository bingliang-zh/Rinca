import * as crypto from 'crypto';
import type { OpenAiCodexModelProfile } from './openaiCodexModels';

type JsonRecord = Record<string, any>;

export interface CodexResponsesRequestOptions {
  forceStream?: boolean;
  model?: OpenAiCodexModelProfile;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function completionId(response: JsonRecord): string {
  return typeof response.id === 'string' && response.id.trim()
    ? response.id
    : `chatcmpl_${crypto.randomUUID().replace(/-/g, '')}`;
}

function contentForResponses(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  return content.map((part) => {
    if (!isRecord(part)) return part;
    if (part.type === 'text') return { type: 'input_text', text: typeof part.text === 'string' ? part.text : '' };
    if (part.type === 'image_url') {
      const image = part.image_url;
      if (typeof image === 'string') return { type: 'input_image', image_url: image };
      if (isRecord(image) && typeof image.url === 'string') {
        return {
          type: 'input_image',
          image_url: image.url,
          ...(typeof image.detail === 'string' ? { detail: image.detail } : {}),
        };
      }
    }
    return part;
  });
}

function toolOutputForResponses(content: unknown): string {
  if (typeof content === 'string') return content;
  try {
    return JSON.stringify(content ?? '');
  } catch {
    return String(content ?? '');
  }
}

function inputForResponses(messages: unknown): unknown[] {
  if (!Array.isArray(messages)) return [];
  const input: unknown[] = [];
  for (const message of messages) {
    if (!isRecord(message)) continue;
    const role = typeof message.role === 'string' ? message.role : 'user';

    if (role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: typeof message.tool_call_id === 'string' ? message.tool_call_id : undefined,
        output: toolOutputForResponses(message.content),
      });
      continue;
    }

    if (role === 'assistant' && Array.isArray(message.tool_calls)) {
      if (message.content !== undefined && message.content !== null && message.content !== '') {
        input.push({ role, content: contentForResponses(message.content) });
      }
      for (const toolCall of message.tool_calls) {
        if (!isRecord(toolCall)) continue;
        const fn = isRecord(toolCall.function) ? toolCall.function : {};
        input.push({
          type: 'function_call',
          call_id: typeof toolCall.id === 'string' ? toolCall.id : undefined,
          name: typeof fn.name === 'string' ? fn.name : '',
          arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
        });
      }
      continue;
    }

    input.push({
      role,
      ...(typeof message.name === 'string' ? { name: message.name } : {}),
      content: contentForResponses(message.content),
    });
  }
  return input;
}

function toolsForResponses(tools: unknown): unknown {
  if (!Array.isArray(tools)) return tools;
  return tools.map((tool) => {
    if (!isRecord(tool) || tool.type !== 'function' || !isRecord(tool.function)) return tool;
    return {
      type: 'function',
      name: tool.function.name,
      ...(tool.function.description !== undefined ? { description: tool.function.description } : {}),
      ...(tool.function.parameters !== undefined ? { parameters: tool.function.parameters } : {}),
      ...(tool.function.strict !== undefined ? { strict: tool.function.strict } : {}),
    };
  });
}

function toolChoiceForResponses(choice: unknown): unknown {
  if (!isRecord(choice) || choice.type !== 'function' || !isRecord(choice.function)) return choice;
  return { type: 'function', name: choice.function.name };
}

function textForResponses(format: unknown): JsonRecord | undefined {
  if (!isRecord(format) || typeof format.type !== 'string' || format.type === 'text') return undefined;
  if (format.type === 'json_object') return { format: { type: 'json_object' } };
  if (format.type === 'json_schema' && isRecord(format.json_schema)) {
    return {
      format: {
        type: 'json_schema',
        ...format.json_schema,
      },
    };
  }
  return undefined;
}

function reasoningForResponses(body: JsonRecord): unknown {
  if (body.reasoning !== undefined) return body.reasoning;
  if (typeof body.reasoning_effort === 'string') return { effort: body.reasoning_effort };
  if (isRecord(body.output_config) && typeof body.output_config.reasoning_effort === 'string') {
    return { effort: body.output_config.reasoning_effort };
  }
  return undefined;
}

/** Convert the public Chat Completions request into the Codex Responses shape. */
export function chatCompletionsToCodexResponses(body: JsonRecord): JsonRecord {
  const request: JsonRecord = {
    ...body,
    input: inputForResponses(body.messages),
    stream: body.stream === true,
    // ChatGPT Codex subscription requests are not persisted upstream. The
    // Codex Responses endpoint rejects omitted/true `store` values.
    store: false,
  };
  // These fields are structurally represented by Responses fields below. All
  // other top-level fields remain intact so new client parameters reach the
  // upstream provider and can be validated there.
  delete request.messages;
  delete request.max_tokens;
  delete request.max_completion_tokens;
  delete request.reasoning_effort;
  delete request.tools;
  delete request.tool_choice;
  delete request.response_format;
  // The Chat stream transformer consumes include_usage locally. Responses
  // rejects this Chat-only field (including Pi SDK's default stream option).
  delete request.stream_options;

  const maxOutputTokens = body.max_completion_tokens ?? body.max_tokens;
  if (maxOutputTokens !== undefined) request.max_output_tokens = maxOutputTokens;

  for (const key of [
    'temperature',
    'top_p',
    'parallel_tool_calls',
    'metadata',
    'truncation',
    'service_tier',
    'include',
    'previous_response_id',
  ]) {
    if (body[key] !== undefined) request[key] = body[key];
  }

  const reasoning = reasoningForResponses(body);
  if (reasoning !== undefined) request.reasoning = reasoning;
  if (body.tools !== undefined) request.tools = toolsForResponses(body.tools);
  if (body.tool_choice !== undefined) request.tool_choice = toolChoiceForResponses(body.tool_choice);
  const text = textForResponses(body.response_format);
  if (text) request.text = text;

  return request;
}

function encryptedReasoningIncludes(include: unknown): string[] {
  const values = Array.isArray(include)
    ? include.filter((value): value is string => typeof value === 'string')
    : [];
  if (!values.includes('reasoning.encrypted_content')) values.push('reasoning.encrypted_content');
  return values;
}

function responsesInput(input: unknown): unknown {
  if (typeof input !== 'string') return input;
  return [{
    role: 'user',
    content: [{ type: 'input_text', text: input }],
  }];
}

function applyModelDefaults(request: JsonRecord, model: OpenAiCodexModelProfile): void {
  const reasoning = isRecord(request.reasoning) ? { ...request.reasoning } : {};
  if (reasoning.effort === undefined && model.defaultReasoningLevel !== undefined) {
    reasoning.effort = model.defaultReasoningLevel;
  }
  if (model.useResponsesLite) reasoning.context = 'all_turns';
  if (Object.keys(reasoning).length > 0) request.reasoning = reasoning;

  if (model.supportVerbosity && model.defaultVerbosity !== undefined) {
    const text = isRecord(request.text) ? { ...request.text } : {};
    if (text.verbosity === undefined) text.verbosity = model.defaultVerbosity;
    request.text = text;
  }

  if (!model.useResponsesLite) return;

  const input = Array.isArray(request.input) ? [...request.input] : [];
  const prefix: unknown[] = [];
  const tools = Array.isArray(request.tools) ? request.tools : [];
  if (tools.length > 0 && !input.some((item) => isRecord(item) && item.type === 'additional_tools')) {
    prefix.push({ type: 'additional_tools', role: 'developer', tools });
  }
  if (typeof request.instructions === 'string' && request.instructions.length > 0) {
    prefix.push({
      role: 'developer',
      content: [{ type: 'input_text', text: request.instructions }],
    });
  }
  request.input = [...prefix, ...input];
  request.instructions = '';
  request.parallel_tool_calls = false;
  delete request.tools;
}

/** Ensure native Responses requests obey the Codex subscription contract. */
export function codexResponsesRequest(
  body: JsonRecord,
  options: CodexResponsesRequestOptions = {},
): JsonRecord {
  const request: JsonRecord = {
    ...body,
    instructions: typeof body.instructions === 'string' ? body.instructions : '',
    ...(body.input === undefined ? {} : { input: responsesInput(body.input) }),
    store: false,
    include: encryptedReasoningIncludes(body.include),
    ...(options.forceStream ? { stream: true } : {}),
  };
  if (options.model) applyModelDefaults(request, options.model);
  return request;
}

interface ParsedSseEvent {
  event: string;
  data: string;
}

function parsedSseEvent(block: string): ParsedSseEvent {
  const data: string[] = [];
  let event = '';
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
  }
  return { event, data: data.join('\n') };
}

const TERMINAL_SSE_EVENTS = new Set([
  'error',
  'response.completed',
  'response.failed',
  'response.incomplete',
  'response.cancelled',
  'response.canceled',
]);

const TERMINAL_RESPONSE_STATUSES = new Set([
  'completed',
  'failed',
  'incomplete',
  'cancelled',
  'canceled',
]);

function terminalSseEvent(event: ParsedSseEvent, parsed: JsonRecord | null): boolean {
  if (event.data === '[DONE]' || TERMINAL_SSE_EVENTS.has(event.event)) return true;
  if (!parsed) return false;
  if (typeof parsed.type === 'string' && TERMINAL_SSE_EVENTS.has(parsed.type)) return true;
  const response = isRecord(parsed.response) ? parsed.response : null;
  return !!response && typeof response.status === 'string' && TERMINAL_RESPONSE_STATUSES.has(response.status);
}

function responseStatus(value: unknown): string {
  return isRecord(value) && typeof value.status === 'string' ? value.status : 'missing';
}

/**
 * Aggregate the Codex endpoint's mandatory SSE transport for a downstream
 * caller that requested a non-streaming Responses object. Adapted to Node's
 * AsyncIterable stream boundary from Apache-2.0 openai-oauth ec7dab2f.
 */
export async function collectCompletedCodexResponseFromSse(
  source: AsyncIterable<Buffer | string>,
): Promise<JsonRecord> {
  let buffer = '';
  let latestResponse: JsonRecord | null = null;
  let latestError: unknown;
  const outputItems = new Map<string, JsonRecord>();

  const completed = (): JsonRecord | null => {
    if (!latestResponse) return null;
    if (Array.isArray(latestResponse.output) && latestResponse.output.length > 0) return latestResponse;
    if (outputItems.size === 0) return latestResponse;
    return { ...latestResponse, output: [...outputItems.values()] };
  };

  const consume = (block: string): JsonRecord | null => {
    const event = parsedSseEvent(block);
    if (!event.data) return null;
    let parsed: JsonRecord | null = null;
    try {
      const value = JSON.parse(event.data);
      if (isRecord(value)) parsed = value;
    } catch {
      // Unknown SSE fields remain ignorable, as required by the SSE format.
    }
    if (event.event === 'error' || parsed?.type === 'error') {
      // Codex normally follows an `error` event with `response.failed`. Keep
      // the diagnostic payload, but do not return the older in-progress
      // response snapshot as if it were terminal.
      latestError = parsed ?? event.data;
      return null;
    }
    if (parsed) {
      const item = isRecord(parsed.item) ? parsed.item : null;
      if (item && typeof item.id === 'string') outputItems.set(item.id, item);
      if (isRecord(parsed.response)) latestResponse = parsed.response;
    }
    if (!terminalSseEvent(event, parsed)) return null;
    const response = completed();
    if (response) return response;
    const error = parsed?.error ?? latestError;
    throw new Error(`Codex SSE stream ended without a Response object${error ? `: ${JSON.stringify(error)}` : ''}`);
  };

  for await (const chunk of source) {
    buffer += chunk.toString();
    let boundary = buffer.match(/\r?\n\r?\n/);
    while (boundary?.index !== undefined) {
      const result = consume(buffer.slice(0, boundary.index));
      buffer = buffer.slice(boundary.index + boundary[0].length);
      if (result) return result;
      boundary = buffer.match(/\r?\n\r?\n/);
    }
  }
  if (buffer.trim()) {
    const result = consume(buffer);
    if (result) return result;
  }
  const lastStatus = responseStatus(latestResponse);
  throw new Error(`Codex SSE stream ended before a terminal response (last status: ${lastStatus})${latestError ? `: ${JSON.stringify(latestError)}` : ''}`);
}

function outputText(response: JsonRecord): string | null {
  if (typeof response.output_text === 'string') return response.output_text;
  const chunks: string[] = [];
  if (Array.isArray(response.output)) {
    for (const item of response.output) {
      if (!isRecord(item) || item.type !== 'message' || !Array.isArray(item.content)) continue;
      for (const part of item.content) {
        if (!isRecord(part)) continue;
        if ((part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') chunks.push(part.text);
      }
    }
  }
  return chunks.length > 0 ? chunks.join('') : null;
}

function outputToolCalls(response: JsonRecord): JsonRecord[] {
  if (!Array.isArray(response.output)) return [];
  return response.output
    .filter((item: unknown): item is JsonRecord => isRecord(item) && item.type === 'function_call')
    .map((item, index) => ({
      id: typeof item.call_id === 'string' ? item.call_id : typeof item.id === 'string' ? item.id : `call_${index}`,
      type: 'function',
      function: {
        name: typeof item.name === 'string' ? item.name : '',
        arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
      },
    }));
}

function chatUsage(usage: unknown): JsonRecord | undefined {
  if (!isRecord(usage)) return undefined;
  const prompt = typeof usage.input_tokens === 'number' ? usage.input_tokens : 0;
  const completion = typeof usage.output_tokens === 'number' ? usage.output_tokens : 0;
  const cached = isRecord(usage.input_tokens_details) && typeof usage.input_tokens_details.cached_tokens === 'number'
    ? usage.input_tokens_details.cached_tokens
    : 0;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
  };
}

/** Convert a completed Codex Responses object into a standard Chat Completion. */
export function codexResponseToChatCompletion(response: JsonRecord, fallbackModel: string): JsonRecord {
  const toolCalls = outputToolCalls(response);
  const message: JsonRecord = {
    role: 'assistant',
    content: outputText(response),
  };
  if (toolCalls.length > 0) message.tool_calls = toolCalls;
  if (response.refusal !== undefined) message.refusal = response.refusal;

  const status = response.status;
  const finishReason = toolCalls.length > 0
    ? 'tool_calls'
    : status === 'incomplete' && response.incomplete_details?.reason === 'max_output_tokens'
      ? 'length'
      : 'stop';
  const result: JsonRecord = {
    id: completionId(response),
    object: 'chat.completion',
    created: typeof response.created === 'number' ? response.created : Math.floor(Date.now() / 1000),
    model: typeof response.model === 'string' ? response.model : fallbackModel,
    choices: [{ index: 0, message, finish_reason: finishReason }],
  };
  const usage = chatUsage(response.usage);
  if (usage) result.usage = usage;
  return result;
}

interface CodexChatStreamTransformer {
  push(chunk: string): string;
  end(): string;
}

function sseData(event: string): JsonRecord | null {
  const data = event
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n')
    .trim();
  if (!data || data === '[DONE]') return data === '[DONE]' ? { __done: true } : null;
  try {
    const parsed = JSON.parse(data);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function sseEventName(event: string): string {
  const line = event.split('\n').find((item) => item.startsWith('event:'));
  return line ? line.slice(6).trim() : '';
}

function streamFrame(payload: JsonRecord): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/** Adapt Codex Responses SSE events to Chat Completions SSE chunks. */
export function createCodexChatStreamTransformer(options: { fallbackModel: string; includeUsage: boolean }): CodexChatStreamTransformer {
  let buffer = '';
  let id = `chatcmpl_${crypto.randomUUID().replace(/-/g, '')}`;
  let model = options.fallbackModel;
  let created = Math.floor(Date.now() / 1000);
  let roleSent = false;
  let finished = false;
  let nextToolIndex = 0;
  const toolIndexes = new Map<string, number>();
  let hasToolCall = false;
  let usage: JsonRecord | undefined;

  const roleFrame = (): string => {
    if (roleSent) return '';
    roleSent = true;
    return streamFrame({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
  };

  const finish = (reason: string = hasToolCall ? 'tool_calls' : 'stop'): string => {
    if (finished) return '';
    finished = true;
    const payload: JsonRecord = {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: reason }],
    };
    if (options.includeUsage && usage) payload.usage = usage;
    return `${roleFrame()}${streamFrame(payload)}data: [DONE]\n\n`;
  };

  const transformEvent = (event: string): string => {
    const type = sseEventName(event);
    const data = sseData(event);
    if (!data) return '';
    if (data.__done) return finish();
    const response = isRecord(data.response) ? data.response : data;
    if (typeof response.id === 'string') id = response.id;
    if (typeof response.model === 'string') model = response.model;
    if (typeof response.created === 'number') created = response.created;

    if (type === 'response.output_text.delta' || type.endsWith('.output_text.delta')) {
      return `${roleFrame()}${streamFrame({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: typeof data.delta === 'string' ? data.delta : '' }, finish_reason: null }] })}`;
    }
    if (type === 'response.refusal.delta' || type.endsWith('.refusal.delta')) {
      return `${roleFrame()}${streamFrame({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { refusal: typeof data.delta === 'string' ? data.delta : '' }, finish_reason: null }] })}`;
    }
    if (type === 'response.output_item.added' || type.endsWith('.output_item.added')) {
      const item = isRecord(data.item) ? data.item : null;
      if (!item || item.type !== 'function_call') return '';
      hasToolCall = true;
      const key = typeof item.id === 'string' ? item.id : `${data.output_index ?? nextToolIndex}`;
      const index = toolIndexes.get(key) ?? nextToolIndex++;
      toolIndexes.set(key, index);
      if (typeof item.call_id === 'string') toolIndexes.set(item.call_id, index);
      toolIndexes.set(`${data.output_index ?? index}`, index);
      return `${roleFrame()}${streamFrame({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { tool_calls: [{ index, id: item.call_id ?? item.id, type: 'function', function: { name: item.name ?? '', arguments: item.arguments ?? '' } }] }, finish_reason: null }] })}`;
    }
    if (type === 'response.function_call_arguments.delta' || type.endsWith('.function_call_arguments.delta')) {
      hasToolCall = true;
      const key = typeof data.item_id === 'string' ? data.item_id : `${data.output_index ?? 0}`;
      const index = toolIndexes.get(key) ?? toolIndexes.get(`${data.output_index ?? 0}`) ?? 0;
      return `${roleFrame()}${streamFrame({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { tool_calls: [{ index, function: { arguments: typeof data.delta === 'string' ? data.delta : '' } }] }, finish_reason: null }] })}`;
    }
    if (type === 'response.completed' || type.endsWith('.completed')) {
      usage = chatUsage(response.usage);
      return finish();
    }
    if (type === 'response.incomplete' || type.endsWith('.incomplete')) {
      usage = chatUsage(response.usage);
      return finish(response.incomplete_details?.reason === 'max_output_tokens' ? 'length' : 'stop');
    }
    if (type === 'response.failed' || type.endsWith('.failed')) {
      const error = response.error ?? data.error ?? { message: 'Codex response failed', type: 'upstream_error' };
      finished = true;
      return `${streamFrame({ error })}data: [DONE]\n\n`;
    }
    return '';
  };

  return {
    push(chunk: string): string {
      buffer += chunk.replace(/\r\n/g, '\n');
      let output = '';
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        output += transformEvent(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');
      }
      return output;
    },
    end(): string {
      let output = '';
      if (buffer.trim()) output += transformEvent(buffer);
      if (!finished) output += finish();
      return output;
    },
  };
}
