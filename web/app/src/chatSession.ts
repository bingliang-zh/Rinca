import {
  type AgentContextCheckpoint,
  type AgentHistorySource,
  type AgentUserContent,
} from './chat/agentTypes';
import { dedupeSources } from './chat/agentSources';
import type { AgentEligibleModelEntry } from './chat/agent';
import type { ChatContent, ChatImagePart, ChatResponseMetadata } from './chat/types';
import { deriveTitle, type ChatHistoryEntry, type ChatHistoryTurn, type ChatFailedAttempt } from './chatHistory';

export type ChatDisplayMode = 'raw' | 'markdown';
export type ChatMode = 'default' | 'custom';

export interface ChatAttachment {
  id: string;
  name: string;
  mediaType: string;
  dataUrl: string;
}

export interface ChatTurn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  attachments?: ChatAttachment[];
  metadata?: ChatResponseMetadata;
  sources?: AgentHistorySource[];
  pending?: boolean;
  error?: string;
}

export interface CurrentSession {
  id: string;
  model: string;
  system: string;
  reasoning: string;
  mode: ChatMode;
  turns: ChatTurn[];
  failedAttempts?: ChatFailedAttempt[];
  retryAttemptId?: string;
  createdAt: number;
  checkpoint?: AgentContextCheckpoint;
  stagedCheckpoint?: AgentContextCheckpoint;
}

export interface QueuedChatMessage {
  id: string;
  text: string;
  attachments: ChatAttachment[];
}

export interface AgentFailure {
  code: string;
  retryable: boolean;
  message: string;
}

export function defaultModeFor(
  model: string,
  entries: AgentEligibleModelEntry[],
  defaultModeEnabled: boolean,
): ChatMode {
  return defaultModeEnabled && modelEligible(model, entries) ? 'default' : 'custom';
}

export function modelEligible(model: string, entries: AgentEligibleModelEntry[]): boolean {
  return entries.some((entry) => entry.key === model);
}

export function eligibleCatalogId(model: string, entries: AgentEligibleModelEntry[]): string | null {
  return entries.find((entry) => entry.key === model)?.catalogId ?? null;
}

export function eligibleProvider(model: string, entries: AgentEligibleModelEntry[]): string {
  const entry = entries.find((item) => item.key === model);
  if (entry?.provider) return entry.provider;
  return entry?.key.split(':', 1)[0] || 'self-host';
}

export function freshSession(
  model: string,
  system: string,
  mode: ChatMode,
  reasoning: string,
): CurrentSession {
  return { id: crypto.randomUUID(), model, system, reasoning, mode, turns: [], createdAt: Date.now() };
}

export function queuedMessageToTurn(message: QueuedChatMessage): ChatTurn {
  return {
    id: message.id,
    role: 'user',
    content: message.text,
    ...(message.attachments.length > 0 ? { attachments: message.attachments } : {}),
  };
}

export function historyTurn(turn: ChatTurn): ChatHistoryTurn {
  return {
    role: turn.role,
    content: turn.content,
    ...(turn.attachments?.length ? { attachments: turn.attachments } : {}),
    ...(turn.sources?.length ? { sources: dedupeSources(turn.sources) } : {}),
    ...(turn.metadata ? { metadata: turn.metadata } : {}),
    ...(turn.error ? { error: turn.error } : {}),
  };
}

export function buildChatHistoryEntry(
  session: CurrentSession,
  existingTitle?: string,
): ChatHistoryEntry | null {
  const turns = session.turns
    .filter((turn) => turn.content.trim().length > 0 || turn.attachments?.length || turn.error
      || (turn.role === 'assistant' && (turn.sources?.length ?? 0) > 0))
    .map(historyTurn);
  if (turns.length === 0 && !session.failedAttempts?.length) return null;
  return {
    id: session.id,
    title: existingTitle ?? deriveTitle(turns.length ? turns : session.failedAttempts?.[0].turns ?? []),
    model: session.model,
    system: session.system || undefined,
    mode: session.mode,
    reasoningEffort: session.reasoning || 'off',
    checkpoint: session.checkpoint,
    turns,
    failedAttempts: session.failedAttempts,
    retryAttemptId: session.retryAttemptId,
    createdAt: session.createdAt,
    updatedAt: Date.now(),
  };
}

type AgentImagePart = { type: 'image'; mediaType: 'image/png' | 'image/jpeg' | 'image/webp'; data: string };

function agentImageParts(turn: ChatTurn): AgentImagePart[] {
  return (turn.attachments ?? []).map((attachment) => ({
    type: 'image' as const,
    mediaType: normalizeAgentMediaType(attachment.mediaType),
    data: dataUrlBase64(attachment.dataUrl),
  }));
}

export function agentUserContentForTurn(turn: ChatTurn): AgentUserContent {
  if (!turn.attachments || turn.attachments.length === 0) return turn.content;
  const parts: Array<{ type: 'text'; text: string } | AgentImagePart> = [];
  if (turn.content.trim()) parts.push({ type: 'text', text: turn.content });
  parts.push(...agentImageParts(turn));
  return parts;
}

export function agentUserContentForBatch(turns: ChatTurn[]): AgentUserContent {
  const texts: string[] = [];
  const images: AgentImagePart[] = [];
  for (const turn of turns) {
    if (turn.content.trim()) texts.push(turn.content);
    images.push(...agentImageParts(turn));
  }
  if (images.length === 0) return texts.join('\n');
  const parts: Array<{ type: 'text'; text: string } | AgentImagePart> = [];
  if (texts.length > 0) parts.push({ type: 'text', text: texts.join('\n') });
  parts.push(...images);
  return parts;
}

function normalizeAgentMediaType(mediaType: string): 'image/png' | 'image/jpeg' | 'image/webp' {
  const normalized = mediaType.trim().toLowerCase();
  if (normalized === 'image/png' || normalized === 'image/jpeg' || normalized === 'image/webp') return normalized;
  throw new Error(`Unsupported Agent image type: ${mediaType}`);
}

function dataUrlBase64(dataUrl: string): string {
  const comma = dataUrl.indexOf(',');
  if (comma === -1 || !dataUrl.slice(0, comma).endsWith(';base64')) {
    throw new Error('Agent image attachments must use a base64 data URL');
  }
  return dataUrl.slice(comma + 1);
}

export function chatContentForTurn(turn: ChatTurn): ChatContent {
  if (!turn.attachments || turn.attachments.length === 0) return turn.content;
  return [
    ...(turn.content ? [{ type: 'text' as const, text: turn.content }] : []),
    ...turn.attachments.map((attachment): ChatImagePart => ({
      type: 'image',
      dataUrl: attachment.dataUrl,
      mediaType: attachment.mediaType,
      name: attachment.name,
    })),
  ];
}
