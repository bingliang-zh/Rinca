export type Role = 'user' | 'assistant' | 'system';

export type ChatApiEndpoint = '/messages' | '/chat/completions' | '/responses';

export interface ChatTextPart {
  type: 'text';
  text: string;
}

export interface ChatImagePart {
  type: 'image';
  dataUrl: string;
  mediaType: string;
  name?: string;
}

export type ChatContentPart = ChatTextPart | ChatImagePart;
export type ChatContent = string | ChatContentPart[];

export interface ChatResponseMetadata {
  ttftMs: number | null;
  durationMs: number;
  outputTokens: number | null;
  outputChars: number;
  decodeTokensPerSecond: number | null;
  decodeCharsPerSecond: number | null;
}

export interface ChatMessage {
  role: Role;
  content: ChatContent;
}

export type ReasoningEffort = string;
export type ReasoningOffMode = 'none' | 'deepseek' | 'omit' | 'anthropic-disabled' | 'anthropic-between-tools';

export interface ChatSendOptions {
  model: string;
  signal?: AbortSignal;
  apiPath?: string;
  endpoint?: ChatApiEndpoint;
  provider?: string;
  /** Optional system prompt. */
  system?: string;
  reasoningEffort?: string;
  /** Native equivalent used when the UI selects Off. */
  reasoningOffMode?: ReasoningOffMode;
  maxTokens?: number;
}

export interface ChatProvider {
  /** Stable id used in URLs and storage. */
  id: string;
  /** Human-readable label for the provider picker. */
  label: string;
  /** Models the user can choose from for this provider. */
  models: string[];
  /** Default model when no selection has been made. */
  defaultModel: string;
  /**
   * Send a chat conversation and stream text deltas. Resolves when the
   * upstream stream closes. Throws on HTTP error.
   */
  send(token: string, messages: ChatMessage[], opts: ChatSendOptions, onDelta: (text: string) => void): Promise<ChatResponseMetadata>;
}
