import type { ChatMessage, ChatResponseMetadata, ChatSendOptions } from './types';
import { reasoningEffortWireValue } from './reasoningOptions';
import { responsesContent } from './content';
import { streamChatResponse } from './stream';

/**
 * Stream the OpenAI Responses API at /api/v1/responses.
 *
 * Wire shape: SSE with named events. The text deltas arrive on
 * `response.output_text.delta` events as `{ delta: "..." }`.
 *
 * The Responses API takes a flat `input` array of role/content items rather
 * than the chat-completions `messages` shape. Simple text-only conversion.
 */
export async function sendOpenAIResponses(
  token: string,
  messages: ChatMessage[],
  opts: ChatSendOptions,
  onDelta: (text: string) => void,
): Promise<ChatResponseMetadata> {
  const input: any[] = [];
  if (opts.system) input.push({ role: 'system', content: opts.system });
  for (const m of messages) {
    if (m.role === 'system' && opts.system) continue;
    input.push({ role: m.role, content: responsesContent(m.content) });
  }

  const body: any = {
    model: opts.model,
    input,
    stream: true,
  };
  if (opts.maxTokens) body.max_output_tokens = opts.maxTokens;
  const wireEffort = reasoningEffortWireValue(opts.reasoningEffort,
    opts.reasoningEffort === 'off' && (opts.reasoningOffMode === 'none' || opts.reasoningOffMode === 'deepseek')
      ? 'none' : undefined);
  if (wireEffort) body.reasoning = { effort: wireEffort };

  return streamChatResponse(token, body, opts.apiPath ?? '/api/v1/responses', opts, onDelta, (data) => {
    if (!data || typeof data !== 'object') return {};
    if (data.type === 'response.failed' || data.type === 'error') {
      throw new Error(data.response?.error?.message ?? data.error?.message
        ?? data.message ?? 'Upstream Responses stream failed');
    }
    // Named-event style: payload includes a `type` field.
    return {
      delta: data.type === 'response.output_text.delta' && typeof data.delta === 'string' ? data.delta : undefined,
      outputTokens: data.response?.usage?.output_tokens ?? data.usage?.output_tokens,
    };
  });
}
