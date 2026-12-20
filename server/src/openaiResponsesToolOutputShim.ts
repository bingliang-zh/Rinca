/**
 * Normalize legacy `function_call_output.output` values for the strict OpenAI
 * schema while preserving native multimodal content arrays.
 *
 * Native `function_call_output.output` values accept strings or content arrays
 * of `input_text`, `input_image` and `input_file` blocks. These must be
 * replayed verbatim; serializing images as JSON destroys visual input.
 * Legacy self-host outputs still need normalization: non-native arrays join
 * their text blocks and JSON-serialize other blocks; objects/scalars are
 * JSON-serialized. This fallback must never flatten native content arrays.
 */

/** Native `function_call_output` content block types accepted by the OpenAI schema. */
export const NATIVE_TOOL_OUTPUT_BLOCK_TYPES = ['input_text', 'input_image', 'input_file'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether a `function_call_output.output` value is a native multimodal
 * content array (strings or arrays of `input_text`, `input_image`,
 * `input_file` blocks). Native values must be replayed verbatim — the
 * legacy stringification shim must never flatten them.
 */
export function isNativeToolOutputContent(output: unknown): boolean {
  if (typeof output === 'string') return true;
  return Array.isArray(output) && output.every(
    (block) => isRecord(block)
      && (NATIVE_TOOL_OUTPUT_BLOCK_TYPES as readonly string[]).includes(String(block.type)),
  );
}

/** Flatten one content-block-ish array into a single string. */
function contentBlocksToText(blocks: unknown[]): string {
  return blocks
    .map((block) => {
      if (typeof block === 'string') return block;
      if (isRecord(block)) {
        if (typeof block.text === 'string') return block.text;
        if (typeof block.content === 'string') return block.content;
      }
      return JSON.stringify(block);
    })
    .join('\n');
}

/**
 * Normalize legacy `function_call_output.output` values for the strict OpenAI
 * schema. Native multimodal content arrays are preserved verbatim; legacy
 * non-string outputs are flattened to text.
 */
export function normalizeOpenAiFunctionCallOutputs(requestBody: unknown): unknown {
  if (!isRecord(requestBody) || !Array.isArray(requestBody.input)) return requestBody;

  let changed = false;
  const input = requestBody.input.map((item: unknown) => {
    if (!isRecord(item) || item.type !== 'function_call_output') return item;
    const output = item.output;
    if (output === undefined || output === null || isNativeToolOutputContent(output)) return item;
    changed = true;
    const text = Array.isArray(output) ? contentBlocksToText(output) : JSON.stringify(output);
    return { ...item, output: text };
  });

  return changed ? { ...requestBody, input } : requestBody;
}
