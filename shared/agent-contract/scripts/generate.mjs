#!/usr/bin/env node
// Regenerates the module entry points from contract.json.
//
// contract.json is the single source of truth for the browser -> Hub -> Pi
// boundary. The generated files exist so every consumer can import plain
// constants: the browser bundle must not read files, and CommonJS, Node ESM and
// Vite all resolve packages differently. The test suite fails if a generated
// file drifts from the JSON, the same freshness rule the Protobuf contracts use.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const contract = JSON.parse(readFileSync(join(root, 'contract.json'), 'utf8'));

// One const per entry, named in SCREAMING_SNAKE_CASE, plus a frozen object.
const constantName = (key) => key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();

const declarations = Object.entries(contract).map(([key, value]) =>
  `export const ${constantName(key)} = ${JSON.stringify(value)};`).join('\n');

const names = Object.keys(contract).map(constantName);

const banner = '/* Generated from contract.json by scripts/generate.mjs. Do not edit. */';

const esm = [
  banner,
  '',
  '/** Every shared value, so a test can compare the two sides without importing them one by one. */',
  'export const CONTRACT = Object.freeze({',
  ...Object.entries(contract).map(([key, value]) => `  ${key}: ${JSON.stringify(value)},`),
  '});',
  '',
  declarations,
  '',
  '/** Exactly one terminal event ends a turn (spec 22 "Stream"). */',
  'export function isTerminalEvent(type) {',
  '  return TERMINAL_EVENTS.includes(type);',
  '}',
  '',
  '/** Public SSE record names; unknown bridge events are never forwarded raw. */',
  'export function isPublicEvent(type) {',
  '  return PUBLIC_EVENTS.includes(type);',
  '}',
  '',
  '/** Codes the bridge may report for one failed turn. */',
  'export function isAgentErrorCode(code) {',
  '  return ERROR_CODES.includes(code);',
  '}',
  '',
].join('\n');

const cjs = [
  banner,
  '',
  'const contract = require(\'./contract.json\');',
  '',
  '/** Exactly one terminal event ends a turn (spec 22 "Stream"). */',
  'function isTerminalEvent(type) {',
  '  return contract.terminalEvents.includes(type);',
  '}',
  '',
  '/** Public SSE record names; unknown bridge events are never forwarded raw. */',
  'function isPublicEvent(type) {',
  '  return contract.publicEvents.includes(type);',
  '}',
  '',
  '/** Codes the bridge may report for one failed turn. */',
  'function isAgentErrorCode(code) {',
  '  return contract.errorCodes.includes(code);',
  '}',
  '',
  'module.exports = Object.freeze({',
  '  CONTRACT: contract,',
  ...Object.keys(contract).map((key) => `  ${constantName(key)}: contract.${key},`),
  '  isTerminalEvent,',
  '  isPublicEvent,',
  '  isAgentErrorCode,',
  '});',
  '',
].join('\n');

// A readonly tuple literal, so `typeof X[number]` yields the union of members.
const tupleType = (values) => `readonly [${values.map((item) => JSON.stringify(item)).join(', ')}]`;
const valueType = (value) => (Array.isArray(value) ? tupleType(value) : typeof value);

const dts = [
  banner,
  '',
  '/** Shared limits and vocabularies for the browser-chat agent boundary.',
  ' *  Behavior and public surface are owned by docs/spec/22-target-web-search-adapter.md;',
  ' *  this contract only fixes the wire shape and the bounds both sides validate. */',
  'export declare const CONTRACT: Readonly<{',
  ...Object.entries(contract).map(([key, value]) => `  ${key}: ${valueType(value)};`),
  '}>;',
  '',
  ...Object.entries(contract).map(([key, value]) =>
    `export declare const ${constantName(key)}: ${valueType(value)};`),
  '',
  'export type AgentImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];',
  'export type AgentProvider = (typeof PROVIDERS)[number];',
  'export type AgentApiEndpoint = (typeof API_ENDPOINTS)[number];',
  'export type AgentReasoningOffMode = (typeof REASONING_OFF_MODES)[number];',
  'export type AgentEventType = (typeof PUBLIC_EVENTS)[number];',
  'export type AgentTerminalEventType = (typeof TERMINAL_EVENTS)[number];',
  'export type AgentErrorCode = (typeof ERROR_CODES)[number];',
  '',
  'export interface AgentTextPart {',
  "  type: 'text';",
  '  text: string;',
  '}',
  '',
  'export interface AgentImagePart {',
  "  type: 'image';",
  '  mediaType: AgentImageMediaType;',
  '  /** Base64 without a data-URL prefix. */',
  '  data: string;',
  '}',
  '',
  'export type AgentUserContent = string | Array<AgentTextPart | AgentImagePart>;',
  '',
  'export interface AgentHistorySource {',
  '  id: string; // scoped to its assistant turn',
  '  title: string;',
  '  url: string; // safe public HTTP(S) URL',
  '}',
  '',
  'export type AgentHistoryMessage =',
  "  | { role: 'user'; content: AgentUserContent }",
  "  | { role: 'assistant'; content: string; sources?: AgentHistorySource[] };",
  '',
  'export interface AgentContextCheckpoint {',
  '  version: 1;',
  '  summary: string;',
  '  /** Cumulative count in the visible transcript (even, browser-owned). */',
  '  covered_history_messages: number;',
  '}',
  '',
  '/** Browser request as the Hub receives it. The Hub adds the resolved endpoint. */',
  'export interface AgentChatRequest {',
  '  conversation_id: string; // browser-generated UUID; coordination only',
  '  turn_id: string; // browser-generated UUID for this submission',
  '  provider: AgentProvider;',
  '  model: string; // exact public catalog id',
  '  checkpoint?: AgentContextCheckpoint;',
  '  history: AgentHistoryMessage[]; // completed tail after the checkpoint',
  '  input: AgentUserContent; // new non-empty user turn',
  '  reasoning_effort?: string;',
  '  api_endpoint?: AgentApiEndpoint;',
  '  /** Optional browser-supplied system prompt, prepended server-side (spec 22). */',
  '  system?: string;',
  '}',
  '',
  '/** Hub-resolved upstream descriptor. User text can never change these values. */',
  'export interface AgentEndpointDescriptor {',
  '  baseUrl: string;',
  '  apiKey: string;',
  '  apiEndpoint?: AgentApiEndpoint;',
  '  supportsImages: boolean;',
  '  reasoningOffMode?: AgentReasoningOffMode;',
  '  contextWindow?: number;',
  '  maxTokens?: number;',
  '}',
  '',
  '/** Internal bridge request: the validated chat contract plus the resolved endpoint. */',
  'export interface AgentBridgeRequest extends AgentChatRequest {',
  '  endpoint: AgentEndpointDescriptor;',
  '}',
  '',
  '/** Usage on the public `usage` event. Wire names stay snake_case on purpose. */',
  'export interface AgentUsage {',
  '  input_tokens?: number;',
  '  output_tokens?: number;',
  '  cache_read_tokens?: number;',
  '  cache_write_tokens?: number;',
  '  model_calls: number;',
  '  search_calls: number;',
  '  /** Terminal event only; the final non-tool round, paired with the duration. */',
  '  final_call_output_tokens?: number;',
  '  /** Terminal event only; wall ms of that same round. Never summed. */',
  '  final_call_duration_ms?: number;',
  '}',
  '',
  'export interface TurnEventMap {',
  "  'turn.started': {",
  '    conversation_id: string;',
  '    turn_id: string;',
  '    request_id: string;',
  '    provider: AgentProvider;',
  '    model: string;',
  '  };',
  "  'context_compaction.started': Record<string, unknown>;",
  "  'context_compaction.completed': {",
  '    checkpoint: AgentContextCheckpoint;',
  '    retained_history_messages: number;',
  '    covered_history_messages: number;',
  '  };',
  "  'output_text.delta': { text: string };",
  "  'web_search.started': { query_count: number };",
  "  'web_search.completed': { result_count: number; sources: AgentHistorySource[] };",
  '  usage: AgentUsage;',
  "  'response.completed': { elapsed_ms: number; stop_reason: string };",
  "  'response.failed': { code: AgentErrorCode; retryable: boolean; message?: string };",
  '}',
  '',
  'export type TurnEvent = {',
  '  [K in AgentEventType]: { type: K } & TurnEventMap[K];',
  '}[AgentEventType];',
  '',
  'export declare function isTerminalEvent(type: string): type is AgentTerminalEventType;',
  'export declare function isPublicEvent(type: string): type is AgentEventType;',
  'export declare function isAgentErrorCode(code: string): code is AgentErrorCode;',
  '',
].join('\n');

writeFileSync(join(root, 'index.mjs'), esm);
writeFileSync(join(root, 'index.cjs'), cjs);
writeFileSync(join(root, 'index.d.ts'), dts);
console.log('generated index.mjs, index.cjs, index.d.ts');
