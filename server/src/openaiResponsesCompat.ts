/**
 * OpenAI Responses input compatibility shims.
 *
 * A conversation that a relayed Codex session runs over a self-host upstream
 * (vLLM) and then continues back on a routed OpenAI/Codex model re-sends the
 * whole transcript as Responses `input`. The self-host leg persists two item
 * shapes the strict OpenAI input schema rejects:
 *
 * 1. Assistant `reasoning` items in the local model's shape carry a
 *    `content` array the OpenAI schema rejects. OpenAI-minted reasoning
 *    items seal their payload in `encrypted_content` and MUST be replayed
 *    verbatim. See openaiResponsesReasoningShim.ts for details.
 *
 * 2. Legacy `function_call_output.output` values must be normalized to
 *    strings, but native multimodal content arrays must be preserved
 *    verbatim. See openaiResponsesToolOutputShim.ts for details.
 *
 * Both shims are no-ops for bodies without affected items (the object is
 * returned unchanged) and touch no other field of the request.
 */

export { stripSelfHostReasoningContent } from './openaiResponsesReasoningShim';
export { isNativeToolOutputContent, NATIVE_TOOL_OUTPUT_BLOCK_TYPES, normalizeOpenAiFunctionCallOutputs } from './openaiResponsesToolOutputShim';
