/**
 * Hub-owned fail-closed search policy extension (spec 22 "Hub-owned policy
 * extension").
 *
 * The extension is defense-in-depth alongside the checked-in pi-web-access
 * config and Pi's tool allowlist. It intercepts every `web_search` tool call
 * before execution; the provider boundary is enforced by RESPECTING the
 * client-supplied provider: the executed call keeps exactly the approved
 * provider the caller requested (absent ⇒ the default), and any other
 * provider is blocked with an explicit fail-closed rejection — never
 * silently rewritten. `workflow`, content/fetch flags, and unknown keys
 * remain pinned/stripped at execution, because they widen neither the
 * provider nor the fetched surface. Genuinely malformed calls (unknown
 * tool, no usable query, bad knob values) and all per-turn budgets still
 * fail the turn closed. It never emits query text or result bodies to the
 * browser.
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { SEARCH_TOOL_NAME, type SearchPolicySession } from './policy.js';
import { AGENT_SYSTEM_PROMPT } from './prompts.js';
import type { AgentHistorySource } from './contract.js';

export const HUB_POLICY_EXTENSION_ID = 'hub:search-policy';

export interface HubPolicyExtensionHooks {
  onSearchStart?: (opts: { toolCallId: string; queryCount: number }) => void;
  onSearchResult?: (opts: { resultCount: number; sources: AgentHistorySource[] }) => void;
}

/**
 * Backend-composed prompt for this turn's sessions. Composition is owned by
 * the turn driver; this extension must install it without appending again.
 */
export interface HubPolicyExtensionOptions extends HubPolicyExtensionHooks {
  /** Complete effective system prompt from the backend turn driver. */
  system?: string;
  apiEndpoint?: import('./contract.js').AgentApiEndpoint;
  reasoning?: string;
  reasoningOffMode?: 'none' | 'deepseek' | 'omit' | 'anthropic-disabled' | 'anthropic-between-tools';
  provider?: string;
}

/**
 * Create a Pi extension factory bound to one request-scoped `SearchPolicySession`.
 * The session lives for exactly one accepted turn, so the extension never holds
 * cross-turn state.
 */
export function createHubPolicyExtensionFactory(
  policy: SearchPolicySession,
  options: HubPolicyExtensionOptions = {},
): (pi: ExtensionAPI) => void {
  const effectivePrompt = options.system ?? AGENT_SYSTEM_PROMPT;
  return (pi: ExtensionAPI): void => {
    // Replace Pi's generated prompt with the exact backend-composed prompt.
    // Browser content cannot replace the appended Hub-owned search policy.
    pi.on('before_agent_start', () => ({ systemPrompt: effectivePrompt }));

    pi.on('before_provider_request', event => {
      if (!event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) return;
      const payload = { ...event.payload } as Record<string, unknown>;
      const off = options.reasoning === 'off';
      const effort = off && options.reasoningOffMode === 'none' ? 'none'
        : off ? undefined : options.reasoning;
      if (options.apiEndpoint === '/responses') {
        const reasoning = { ...(payload.reasoning as Record<string, unknown> | undefined) };
        if (effort) reasoning.effort = effort;
        else if (options.provider === 'deepseek') reasoning.effort = 'none';
        else delete reasoning.effort;
        if (Object.keys(reasoning).length) payload.reasoning = reasoning;
        else delete payload.reasoning;
      } else if (options.apiEndpoint === '/messages') {
        // A declared none tier means this API's standard off field, which on
        // Messages is the Anthropic disabled value (spec 60).
        if (off && options.reasoningOffMode === 'none') {
          payload.thinking = { type: 'disabled' };
          delete payload.output_config;
          return payload;
        }
        if (off && options.reasoningOffMode === 'anthropic-disabled') {
          payload.thinking = { type: 'disabled' };
          payload.output_config = { effort: 'high' };
          return payload;
        }
        if (off && options.reasoningOffMode === 'anthropic-between-tools') {
          payload.thinking = { type: 'between_tools' };
          payload.output_config = { effort: 'high' };
          return payload;
        }
        const output = { ...(payload.output_config as Record<string, unknown> | undefined) };
        if (effort) output.effort = effort;
        else delete output.effort;
        if (Object.keys(output).length) payload.output_config = output;
        else delete payload.output_config;
        if (effort) payload.thinking = { type: options.provider === 'deepseek' ? 'enabled' : 'adaptive' };
        else if (options.provider === 'deepseek') payload.thinking = { type: 'disabled' };
        else delete payload.thinking;
      } else {
        if (effort) payload.reasoning_effort = effort;
        else delete payload.reasoning_effort;
        // DeepSeek's native Chat API has a separate thinking switch. Never let
        // the SDK's local "off" default contradict the requested effort.
        if (options.provider === 'deepseek') {
          payload.thinking = { type: effort ? 'enabled' : 'disabled' };
        }
      }
      return payload;
    });

    pi.on('tool_call', (event) => {
      if (event.toolName !== SEARCH_TOOL_NAME) {
        // Built-in tools are disabled elsewhere; block anything unexpected and
        // fail the turn closed (unknown tools must never reach the model loop).
        policy.markFailed('agent_invalid_request');
        return { block: true, reason: 'Only web_search is allowed in this agent', terminate: true };
      }
      const verdict = policy.evaluate(event.input);
      if (!verdict.ok) {
        // Fail-closed policy rejection (unknown tool / no usable query / bad
        // knob value / disallowed provider / budget): record a terminal
        // failure and ask Pi to stop after this tool batch so the turn
        // surfaces response.failed instead of a green ok (review items
        // #2/#5). Advertised-but-pinned knobs (workflow/content) are NOT
        // rejected here; they are sanitized below and the turn continues.
        // The PROVIDER, in contrast, is respected: a disallowed provider is
        // rejected explicitly instead of being rewritten (spec 22).
        policy.markFailed(verdict.code);
        return { block: true, reason: verdict.reason, terminate: true };
      }
      // Normalize the arguments in place so pi-web-access executes only the
      // approved ordered query list on the approved provider the caller
      // asked for (the verdict only passes allowlisted provider values).
      const normalized: Record<string, unknown> = {
        provider: verdict.provider,
        workflow: 'none',
      };
      if (verdict.queries.length === 1) {
        normalized.query = verdict.queries[0];
      } else {
        normalized.queries = verdict.queries;
      }
      // pi-web-access reads the result count from `numResults` -- the only
      // pinned result-count knob; `maxResults`/`count`/`limit` are rejected.
      normalized.numResults = verdict.maxResults;
      // Forward the validated safe scoping knobs (recencyFilter / domainFilter)
      // so real models that emit them get their intended freshness/domain
      // scoping; every other input key is stripped below.
      if (verdict.recencyFilter !== undefined) normalized.recencyFilter = verdict.recencyFilter;
      if (verdict.domainFilter !== undefined && verdict.domainFilter.length > 0) {
        normalized.domainFilter = [...verdict.domainFilter];
      }
      for (const key of Object.keys(event.input)) {
        if (!(key in normalized)) delete event.input[key];
      }
      Object.assign(event.input, normalized);
      options.onSearchStart?.({ toolCallId: event.toolCallId, queryCount: verdict.queries.length });
      return undefined;
    });

    pi.on('tool_result', (event) => {
      if (event.toolName !== SEARCH_TOOL_NAME) return undefined;
      // Enforce the 64 KiB model-facing budget at the tool_result boundary —
      // BEFORE the body reaches the vLLM context (review item #4). An oversized
      // search return is truncated/flagged as an error and the turn is marked
      // for explicit failure; the full body never enters the model context.
      const text = joinedTextContent(event.content);
      const bytes = Buffer.byteLength(text, 'utf8');
      if (!policy.recordOutputBytes(bytes)) {
        policy.markFailed('agent_search_failed');
        return {
          content: [{ type: 'text', text: 'Error: web_search output exceeded the Hub policy byte budget.' }],
          isError: true,
        };
      }
      return undefined;
    });

    pi.on('turn_end', () => {
      // The per-turn policy session is discarded with the request-scoped
      // AgentSession; nothing crosses turns.
      return undefined;
    });
  };
}


/** Join every text part of a tool result body (defense against multi-part output). */
function joinedTextContent(content: Array<{ type?: string; text?: string }>): string {
  return (content ?? [])
    .filter((part): part is { type: string; text: string } => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}
