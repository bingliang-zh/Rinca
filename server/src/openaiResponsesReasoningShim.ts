/**
 * Drop the local-model `content`/`pending_content` payload from `reasoning`
 * input items so the OpenAI input schema accepts the re-sent transcript.
 *
 * Self-host legs persist reasoning items with a non-empty `content` array
 * (e.g. `[{ type: "reasoning_text", text }]`), while the OpenAI schema accepts
 * `reasoning` input items with `content` restricted to an empty array — every
 * such item 400s as "Invalid 'input[N].content': array too long".
 *
 * OpenAI-minted reasoning items seal their payload in `encrypted_content` and
 * MUST be replayed verbatim, so only `content`/`pending_content` fields are
 * removed (they are the local-model-only payload; on OpenAI leg resumes
 * nothing can be recovered from them anyway). `summary`, `id`, `status`,
 * `encrypted_content` and every other field survive.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function stripSelfHostReasoningContent(requestBody: unknown): unknown {
  if (!isRecord(requestBody) || !Array.isArray(requestBody.input)) return requestBody;

  let changed = false;
  const input = requestBody.input.map((item: unknown) => {
    if (!isRecord(item) || item.type !== 'reasoning') return item;
    if (!Array.isArray(item.content) && !Array.isArray(item.pending_content)) return item;
    changed = true;
    const copy: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(item)) {
      if ((key === 'content' || key === 'pending_content') && Array.isArray(value) && value.length > 0) continue;
      copy[key] = value;
    }
    return copy;
  });

  return changed ? { ...requestBody, input } : requestBody;
}
