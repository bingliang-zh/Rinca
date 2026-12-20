import type { ChatMessage, ChatResponseMetadata, ChatSendOptions } from './types';
import { reasoningEffortWireValue } from './reasoningOptions';
import { openAiContent } from './content';
import { streamChatResponse } from './stream';

/**
 * Stream the OpenAI Chat-Completions API at /api/v1/chat/completions.
 *
 * Wire shape: standard OpenAI SSE — `data: {...}\n\n` lines, terminated by
 * `data: [DONE]`. Token deltas live in `choices[0].delta.content`.
 */
export async function sendOpenAIChat(
  token: string,
  messages: ChatMessage[],
  opts: ChatSendOptions,
  onDelta: (text: string) => void,
): Promise<ChatResponseMetadata> {
  const wire: any[] = [];
  if (opts.system) wire.push({ role: 'system', content: opts.system });
  for (const m of messages) {
    if (m.role === 'system' && opts.system) continue;
    wire.push({ role: m.role, content: openAiContent(m.content) });
  }

  const body: any = {
    model: opts.model,
    messages: wire,
    stream: true,
  };
  // vLLM exposes completion token usage through the standard final stream
  // chunk. Keep this opt-in for self-host so Copilot/Codex upstreams never
  // receive a provider-specific request extension.
  if (opts.provider === 'self-host') body.stream_options = { include_usage: true };
  if (opts.maxTokens) {
    if (opts.provider === 'self-host' || opts.provider === 'deepseek') body.max_tokens = opts.maxTokens;
    else body.max_completion_tokens = opts.maxTokens;
  }
  const wireEffort = reasoningEffortWireValue(opts.reasoningEffort,
    opts.reasoningEffort === 'off' && opts.reasoningOffMode === 'none' ? 'none' : undefined);
  if (wireEffort) body.reasoning_effort = wireEffort;
  if (opts.reasoningOffMode === 'deepseek') {
    body.thinking = { type: opts.reasoningEffort === 'off' ? 'disabled' : 'enabled' };
  }

  return streamChatResponse(token, body, opts.apiPath ?? '/api/v1/chat/completions', opts, onDelta, (data) => ({
    delta: data.choices?.[0]?.delta?.content,
    outputTokens: data.usage?.completion_tokens,
  }));
}
