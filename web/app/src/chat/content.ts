import type { ChatContent, ChatContentPart, ChatMessage, ChatTextPart } from './types';

export function textFromContent(content: ChatContent): string {
  if (typeof content === 'string') return content;
  return content.filter((part): part is Extract<ChatContentPart, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('');
}

export function openAiContent(content: ChatContent): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') return content;
  return content.map((part) => part.type === 'text'
    ? { type: 'text', text: part.text }
    : { type: 'image_url', image_url: { url: part.dataUrl } });
}

export function responsesContent(content: ChatContent): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') return content;
  return content.map((part) => part.type === 'text'
    ? { type: 'input_text', text: part.text }
    : { type: 'input_image', image_url: part.dataUrl });
}

export function claudeContent(content: ChatContent): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') return content;
  return content.map((part) => {
    if (part.type === 'text') return { type: 'text', text: part.text };
    const comma = part.dataUrl.indexOf(',');
    const data = comma >= 0 ? part.dataUrl.slice(comma + 1) : part.dataUrl;
    return {
      type: 'image',
      source: { type: 'base64', media_type: part.mediaType, data },
    };
  });
}
/**
 * Merge runs of consecutive user-role messages into a single message.
 *
 * A batch flush of queued sends can place several user turns back to back
 * in the transcript; upstream surfaces (the Claude `/messages` API in
 * particular) reject consecutive same-role messages. The visible
 * transcript keeps each queued message as its own bubble, so this only
 * ever shapes the wire payload.
 */
export function mergeConsecutiveUserMessages(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const message of messages) {
    const previous = out[out.length - 1];
    if (message.role === 'user' && previous && previous.role === 'user') {
      previous.content = mergeMessageContent(previous.content, message.content);
    } else {
      out.push({ ...message });
    }
  }
  return out;
}

function toParts(content: ChatContent): ChatContentPart[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  return [...content];
}

/**
 * Combine the content of two user messages: text parts are joined with a
 * newline, image parts are kept in order. A text-only result is returned
 * as a plain string.
 */
export function mergeMessageContent(first: ChatContent, second: ChatContent): ChatContent {
  const joined = [...toParts(first), ...toParts(second)];
  if (joined.length === 0) return '';
  if (joined.every((part) => part.type === 'text')) {
    return joined.map((part) => (part as ChatTextPart).text).join('\n');
  }
  return joined;
}
