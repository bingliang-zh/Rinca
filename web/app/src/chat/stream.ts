import type { ChatResponseMetadata, ChatSendOptions } from './types';
import { createStreamMetrics } from './streamMetrics';
import { authHeaders } from '../api';

export interface ChatStreamEvent {
  delta?: string;
  outputTokens?: unknown;
}

export async function streamChatResponse(
  token: string,
  body: unknown,
  apiPath: string,
  opts: ChatSendOptions,
  onDelta: (text: string) => void,
  readEvent: (data: any) => ChatStreamEvent,
): Promise<ChatResponseMetadata> {
  const resp = await fetch(apiPath, {
    method: 'POST',
    headers: { ...authHeaders(token), 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(body),
    signal: opts.signal,
  });
  if (!resp.ok) throw new Error(`${resp.status} ${await resp.text()}`);
  if (!resp.body) throw new Error('no response body');

  const reader = resp.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  const metrics = createStreamMetrics();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let newline: number;
    while ((newline = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, newline).replace(/\r$/, '');
      buf = buf.slice(newline + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trimStart();
      if (!data || data === '[DONE]') continue;
      try {
        const parsed = JSON.parse(data);
        if (!parsed || typeof parsed !== 'object') continue;
        const event = readEvent(parsed);
        if (event.delta) { metrics.output(event.delta); onDelta(event.delta); }
        metrics.usage(event.outputTokens);
      } catch (error) {
        if (error instanceof SyntaxError) continue;
        throw error;
      }
    }
  }
  return metrics.finish();
}
