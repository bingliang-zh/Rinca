import type { ChatMessage, ChatResponseMetadata, ChatSendOptions } from './types';
import { reasoningEffortWireValue } from './reasoningOptions';
import { claudeContent, textFromContent } from './content';
import { streamChatResponse } from './stream';

/**
 * Display labels for known model ids. Catalog models without a label here show
 * their raw id, which is fine.
 */
export const CLAUDE_LABELS: Record<string, string> = {
  'claude-haiku-4.5':    'Haiku 4.5',
  'claude-haiku-4-5':    'Haiku 4.5',
  'claude-sonnet-4':     'Sonnet 4',
  'claude-sonnet-4.5':   'Sonnet 4.5',
  'claude-sonnet-4-5':   'Sonnet 4.5',
  'claude-sonnet-4.6':   'Sonnet 4.6',
  'claude-sonnet-4-6':   'Sonnet 4.6',
  'claude-opus-4.5':     'Opus 4.5',
  'claude-opus-4-5':     'Opus 4.5',
  'claude-opus-4.6':     'Opus 4.6',
  'claude-opus-4-6':     'Opus 4.6',
  'claude-opus-4.6-1m':  'Opus 4.6 · 1M',
  'claude-opus-4-6-1m':  'Opus 4.6 · 1M',
  'claude-opus-4.7':     'Opus 4.7',
  'claude-opus-4-7':     'Opus 4.7',
  'claude-opus-4.7-1m':  'Opus 4.7 · 1M',
  'claude-opus-4-7-1m':  'Opus 4.7 · 1M',
  'claude-opus-4.8':     'Opus 4.8',
  'claude-opus-4.8-1m':  'Opus 4.8 · 1M',
};

export async function sendClaude(
  token: string,
  messages: ChatMessage[],
  opts: ChatSendOptions,
  onDelta: (text: string) => void,
): Promise<ChatResponseMetadata> {
  const system = opts.system ?? messages.find((m) => m.role === 'system')?.content;
  const turns = messages.filter((m) => m.role !== 'system');

  const maxTokens = opts.maxTokens ?? 4096;
  const wireEffort = reasoningEffortWireValue(opts.reasoningEffort);
  const body = {
    model: opts.model,
    max_tokens: maxTokens,
    stream: true,
    ...(system ? { system: textFromContent(system) } : {}),
    ...(wireEffort ? {
      thinking: { type: opts.provider === 'deepseek' ? 'enabled' : 'adaptive' },
      output_config: { effort: wireEffort },
    } : opts.reasoningEffort === 'off' && (opts.reasoningOffMode === 'deepseek' || opts.reasoningOffMode === 'none')
      ? { thinking: { type: 'disabled' } }
      : opts.reasoningEffort === 'off' && opts.reasoningOffMode === 'anthropic-disabled'
        ? { thinking: { type: 'disabled' }, output_config: { effort: 'high' } }
        : opts.reasoningEffort === 'off' && opts.reasoningOffMode === 'anthropic-between-tools'
          ? { thinking: { type: 'between_tools' }, output_config: { effort: 'high' } } : {}),
    messages: turns.map((m) => ({ role: m.role, content: claudeContent(m.content) })),
  };

  return streamChatResponse(token, body, opts.apiPath ?? '/api/v1/messages', opts, onDelta, (data) => ({
    delta: data.type === 'content_block_delta' && data.delta?.type === 'text_delta' ? data.delta.text ?? '' : undefined,
    outputTokens: data.usage?.output_tokens,
  }));
}
