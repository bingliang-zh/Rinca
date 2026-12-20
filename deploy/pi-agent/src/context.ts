/**
 * Deterministic canonical-context construction (spec 22 "Stateless
 * Conversation Invariant" and "Context-Window Policy").
 *
 * Canonical context is the optional context checkpoint plus the validated
 * uncompacted user/assistant history tail and bounded source references. It is
 * the sole model-facing cross-turn conversation context. The server holds no
 * hidden Pi conversation state.
 */

import type {
  AgentChatRequest,
  AgentContextCheckpoint,
  AgentHistorySource,
  AgentUserContent,
} from './contract.js';

/**
 * A model-facing message plus deterministic adapter metadata. `isSummary`
 * marks a checkpoint's compaction-summary boundary, which must precede the
 * retained tail. `ordinal` is the deterministic monotonic history ordinal used
 * as the Pi synthetic timestamp (never wall-clock time).
 */
export interface CanonicalMessage {
  role: 'user' | 'assistant';
  content: AgentUserContent;
  sources?: AgentHistorySource[];
  isSummary: boolean;
  ordinal: number;
}

export interface CanonicalContext {
  checkpoint?: AgentContextCheckpoint;
  /** Ranked list of model-affecting messages in model order. */
  messages: CanonicalMessage[];
  /** Number of retained history messages supplied by the browser. */
  retainedTailCount: number;
}

/**
 * Render bounded assistant source references in a fixed, deterministic format
 * next to the corresponding assistant text. The bridge does not recreate a
 * tool result or claim the old source was searched again.
 */
export function renderSources(sources: AgentHistorySource[] | undefined): string {
  if (!sources || sources.length === 0) return '';
  const rows = sources
    .slice(0, 30)
    .map((source, index) => `${index + 1}. ${source.title}: ${source.url}`)
    .join('\n');
  return `\n\n[Sources]\n${rows}`;
}

/**
 * Build the canonical model-facing context for one accepted turn.
 *
 * - Without a checkpoint, the browser-provided history is the complete prior
 *   successful transcript.
 * - With a checkpoint, the checkpoint summary precedes the retained tail.
 * - Tail roles were already validated to strictly alternate and end on a
 *   completed assistant turn.
 */
export function buildCanonicalContext(request: AgentChatRequest): CanonicalContext {
  const messages: CanonicalMessage[] = [];
  let ordinal = 0;
  if (request.checkpoint) {
    messages.push({
      role: 'assistant',
      content: request.checkpoint.summary,
      isSummary: true,
      ordinal: ordinal++,
    });
  }
  for (const message of request.history) {
    messages.push({
      role: message.role,
      content: message.role === 'assistant'
        ? message.content + renderSources(message.sources)
        : message.content,
      isSummary: false,
      ordinal: ordinal++,
    });
  }
  messages.push({
    role: 'user',
    content: request.input,
    isSummary: false,
    ordinal: ordinal++,
  });
  return {
    checkpoint: request.checkpoint,
    messages,
    retainedTailCount: request.history.length,
  };
}

/**
 * Predict the approximate UTF-8 token size of canonical model-facing content
 * for the context-window gate. This is a conservative byte-based estimate used
 * only to decide whether compaction is required; the pinned model capability
 * profile owns the authoritative budget.
 */
export function estimateCanonicalBytes(context: CanonicalContext): number {
  let total = 0;
  for (const message of context.messages) {
    total += contentByteLength(message.content);
    if (message.sources) {
      total += Buffer.byteLength(renderSources(message.sources), 'utf8');
    }
  }
  return total;
}

/** Approximate model-facing size; image bytes are already bounded separately. */
export function contentByteLength(content: AgentUserContent): number {
  if (typeof content === 'string') return Buffer.byteLength(content, 'utf8');
  return content.reduce((sum, part) => (
    sum + (part.type === 'text'
      ? Buffer.byteLength(part.text, 'utf8')
      : Math.ceil(part.data.length * 3 / 4))
  ), 0);
}

/** Concatenate only the text parts for text-only summaries and token budgets. */
export function contentText(content: AgentUserContent): string {
  if (typeof content === 'string') return content;
  return content.map((part) => (part.type === 'text' ? part.text : '[image]')).join('');
}


/** Flatten canonical message content into the token estimator's input shape. */
export function contentForEstimate(content: AgentUserContent): Array<string | { type: 'text'; text: string } | { type: 'image'; data: string }> {
  return typeof content === 'string' ? [content] : content;
}
