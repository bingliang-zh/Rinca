/**
 * Gemini OpenAI-compatibility request shim.
 *
 * Google's OpenAI-compatible endpoint (/v1beta/openai/chat/completions)
 * deserializes request bodies with protojson, which rejects every JSON field
 * the OpenAI schema has no counterpart for — regardless of value. Clients
 * built for OpenAI (Pi's openai-completions adapter, the OpenAI SDK) send
 * those fields unconditionally, so Gemini agent turns failed with HTTP 400
 * ("Unknown name \"store\" / \"strict\": Cannot find field.") and the chat
 * UI surfaced agent_runtime_unavailable.
 *
 * Measured against generativelanguage.googleapis.com (2026-12):
 * - top-level `store`, `prompt_cache_key`, `prompt_cache_retention` → 400
 * - per-tool `strict` → 400 ("Unknown name \"strict\" at 'tools[0]'")
 * - `max_completion_tokens`, `stream_options`, `tool_choice`, `user`,
 *   `service_tier`, `reasoning_content`, `additionalProperties: false` → 200
 *
 * Gemini thinking models additionally reject replayed assistant tool calls
 * that carry no `thought_signature` ("Function call is missing a
 * thought_signature in functionCall parts"). Clients on the OpenAI
 * chat-completions path drop the Google-only `extra_content` blob, so the
 * shim replays a Google-sanctioned sentinel
 * (`skip_thought_signature_validator`) that passes validation without the
 * original thinking context. Signatures the client did preserve pass
 * through untouched.
 *
 * The shim is a no-op (returns the same object) for bodies without any
 * affected field, and mutates only freshly copied structures.
 */

export const GEMINI_SKIP_THOUGHT_SIGNATURE = 'skip_thought_signature_validator';

const DROPPED_TOP_LEVEL_FIELDS = ['store', 'prompt_cache_key', 'prompt_cache_retention'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when anything was changed; false means the caller may reuse the input. */
function normalizeGeminiTool(tool: Record<string, unknown>): { tool: Record<string, unknown>; changed: boolean } {
  if (!('strict' in tool)) return { tool, changed: false };
  const { strict: _strict, ...rest } = tool;
  return { tool: rest, changed: true };
}

function normalizeGeminiToolCall(
  toolCall: Record<string, unknown>,
): { toolCall: Record<string, unknown>; changed: boolean } {
  const isFunctionToolCall = toolCall.type === undefined || toolCall.type === 'function';
  if (!isFunctionToolCall || 'extra_content' in toolCall) return { toolCall, changed: false };
  return {
    toolCall: {
      ...toolCall,
      extra_content: { google: { thought_signature: GEMINI_SKIP_THOUGHT_SIGNATURE } },
    },
    changed: true,
  };
}

/**
 * Rewire an OpenAI chat-completions body for Google's stricter OpenAI
 * compat endpoint. Returns the input unchanged when no shim applies.
 */
export function normalizeGeminiChatRequest(body: unknown): unknown {
  if (!isRecord(body)) return body;

  let changed = false;
  let next: Record<string, unknown> = body;
  const copy = () => {
    if (!changed) next = { ...body };
    changed = true;
  };

  for (const field of DROPPED_TOP_LEVEL_FIELDS) {
    if (field in next) {
      copy();
      delete next[field];
    }
  }

  if (Array.isArray(next.tools)) {
    const tools: unknown[] = [];
    let toolsChanged = false;
    for (const tool of next.tools) {
      if (isRecord(tool)) {
        const result = normalizeGeminiTool(tool);
        toolsChanged = toolsChanged || result.changed;
        tools.push(result.tool);
      } else {
        tools.push(tool);
      }
    }
    if (toolsChanged) {
      copy();
      next.tools = tools;
    }
  }

  if (Array.isArray(next.messages)) {
    const messages: unknown[] = [];
    let messagesChanged = false;
    for (const message of next.messages) {
      if (isRecord(message) && message.role === 'assistant' && Array.isArray(message.tool_calls)) {
        const toolCalls: unknown[] = [];
        let callsChanged = false;
        for (const toolCall of message.tool_calls) {
          if (isRecord(toolCall)) {
            const result = normalizeGeminiToolCall(toolCall);
            callsChanged = callsChanged || result.changed;
            toolCalls.push(result.toolCall);
          } else {
            toolCalls.push(toolCall);
          }
        }
        if (callsChanged) {
          copy();
          messages.push({ ...message, tool_calls: toolCalls });
          messagesChanged = true;
          continue;
        }
      }
      messages.push(message);
    }
    if (messagesChanged) next.messages = messages;
  }

  return changed ? next : body;
}
