type JsonRecord = Record<string, any>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function sseEvent(block: string): { event: string; data: string } {
  let event = '';
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
  }
  return { event, data: data.join('\n').trim() };
}

function eventError(event: string, payload: JsonRecord): Error {
  const error = isRecord(payload.error) ? payload.error : null;
  const message = typeof error?.message === 'string'
    ? error.message
    : typeof payload.message === 'string'
      ? payload.message
      : event || 'upstream Anthropic Messages stream error';
  return new Error(message);
}

function ensureMessage(message: JsonRecord | null): JsonRecord {
  if (message) {
    if (!Array.isArray(message.content)) message.content = [];
    return message;
  }
  return {
    type: 'message',
    role: 'assistant',
    content: [],
  };
}

function blockAt(message: JsonRecord, index: number): JsonRecord {
  message.content = Array.isArray(message.content) ? message.content : [];
  while (message.content.length <= index) message.content.push({ type: 'text', text: '' });
  const current = message.content[index];
  if (isRecord(current)) return current;
  const block = { type: 'text', text: '' };
  message.content[index] = block;
  return block;
}

function mergeUsage(message: JsonRecord, usage: unknown): void {
  if (!isRecord(usage)) return;
  message.usage = {
    ...(isRecord(message.usage) ? message.usage : {}),
    ...usage,
  };
}

function applyContentBlockDelta(
  message: JsonRecord,
  index: number,
  delta: JsonRecord,
  inputDeltas: Map<number, string>,
): void {
  const block = blockAt(message, index);
  switch (delta.type) {
    case 'text_delta':
      if (typeof delta.text === 'string') {
        if (typeof block.text !== 'string') block.text = '';
        block.text += delta.text;
      }
      return;
    case 'thinking_delta':
      if (typeof delta.thinking === 'string') {
        if (typeof block.thinking !== 'string') block.thinking = '';
        block.thinking += delta.thinking;
      }
      return;
    case 'signature_delta':
      if (typeof delta.signature === 'string') {
        if (typeof block.signature !== 'string') block.signature = '';
        block.signature += delta.signature;
      }
      return;
    case 'input_json_delta':
      if (typeof delta.partial_json === 'string') {
        inputDeltas.set(index, `${inputDeltas.get(index) ?? ''}${delta.partial_json}`);
      }
      return;
    case 'citations_delta':
      if (delta.citation !== undefined) {
        const citations = Array.isArray(block.citations) ? block.citations : [];
        citations.push(delta.citation);
        block.citations = citations;
      }
      return;
    default:
      // Preserve future same-protocol delta fields without allowing a delta's
      // `type` to replace the content block type.
      for (const [key, value] of Object.entries(delta)) {
        if (key !== 'type') block[key] = value;
      }
  }
}

/**
 * Aggregate a native Anthropic Messages SSE response into the non-streaming
 * Message object expected by a caller. A few vLLM-compatible servers ignore
 * `stream: true`; a JSON body is accepted as a transparent fallback.
 */
export async function collectCompletedAnthropicMessageFromSse(
  source: AsyncIterable<Buffer | string>,
  options: { onChunk?: () => void } = {},
): Promise<JsonRecord> {
  let mode: 'unknown' | 'json' | 'sse' = 'unknown';
  let raw = '';
  let sseBuffer = '';
  let message: JsonRecord | null = null;
  const inputDeltas = new Map<number, string>();
  let terminal = false;

  const consume = (block: string): void => {
    const parsedEvent = sseEvent(block);
    if (!parsedEvent.data) return;
    if (parsedEvent.data === '[DONE]') {
      terminal = true;
      return;
    }
    const parsed = parseJson(parsedEvent.data);
    if (!isRecord(parsed)) return;
    const type = typeof parsed.type === 'string' ? parsed.type : parsedEvent.event;
    if (parsedEvent.event === 'error' || type === 'error' || type.endsWith('.error')) {
      throw eventError(type, parsed);
    }
    switch (type) {
      case 'message_start':
        if (isRecord(parsed.message)) {
          message = {
            ...parsed.message,
            ...(Array.isArray(parsed.message.content) ? { content: parsed.message.content.map((item: unknown) => isRecord(item) ? { ...item } : item) } : {}),
          };
          if (isRecord(parsed.message.usage)) mergeUsage(message, parsed.message.usage);
        } else {
          message = ensureMessage(message);
        }
        return;
      case 'content_block_start': {
        message = ensureMessage(message);
        const index = typeof parsed.index === 'number' && parsed.index >= 0 ? Math.floor(parsed.index) : 0;
        if (isRecord(parsed.content_block)) {
          message.content = Array.isArray(message.content) ? message.content : [];
          while (message.content.length <= index) message.content.push({ type: 'text', text: '' });
          message.content[index] = { ...parsed.content_block };
        } else {
          blockAt(message, index);
        }
        return;
      }
      case 'content_block_delta': {
        message = ensureMessage(message);
        const index = typeof parsed.index === 'number' && parsed.index >= 0 ? Math.floor(parsed.index) : 0;
        if (isRecord(parsed.delta)) applyContentBlockDelta(message, index, parsed.delta, inputDeltas);
        return;
      }
      case 'message_delta':
        message = ensureMessage(message);
        if (isRecord(parsed.delta)) message = { ...message, ...parsed.delta };
        mergeUsage(message, parsed.usage);
        return;
      case 'message_stop':
        terminal = true;
        return;
      default:
        // ping, content_block_stop, and future lifecycle events are
        // intentionally ignored after their known fields have been handled.
        if (type.endsWith('.failed') || type === 'failed') throw eventError(type, parsed);
    }
  };

  const consumeSseFrames = (text: string): void => {
    sseBuffer += text;
    while (true) {
      const boundary = sseBuffer.match(/\r?\n\r?\n/);
      if (!boundary || boundary.index === undefined) return;
      const block = sseBuffer.slice(0, boundary.index);
      sseBuffer = sseBuffer.slice(boundary.index + boundary[0].length);
      consume(block);
    }
  };

  for await (const chunk of source) {
    options.onChunk?.();
    const text = chunk.toString();
    if (mode === 'unknown') {
      raw += text;
      const first = raw.trimStart();
      if (first.startsWith('{') || first.startsWith('[')) mode = 'json';
      else if (first.length > 0) mode = 'sse';
      if (mode === 'sse') {
        consumeSseFrames(raw);
        raw = '';
      }
    } else if (mode === 'json') {
      raw += text;
    } else {
      consumeSseFrames(text);
    }
  }

  if (mode === 'json') {
    const parsed = parseJson(raw.trim());
    if (isRecord(parsed)) return parsed;
    throw new Error('upstream Anthropic response was not valid JSON');
  }
  if (mode === 'unknown' && raw.trim()) {
    const parsed = parseJson(raw.trim());
    if (isRecord(parsed)) return parsed;
  }
  if (mode === 'sse' && sseBuffer.trim()) consume(sseBuffer);
  if (!terminal) throw new Error('Anthropic SSE stream ended before message_stop');
  if (!message) throw new Error('Anthropic SSE stream ended without a Message object');

  message = ensureMessage(message);
  for (const [index, rawInput] of inputDeltas) {
    if (!rawInput) continue;
    const parsedInput = parseJson(rawInput);
    if (parsedInput === null || !isRecord(parsedInput)) {
      throw new Error(`Anthropic tool input at content block ${index} was not valid JSON`);
    }
    blockAt(message, index).input = parsedInput;
  }
  return message;
}
