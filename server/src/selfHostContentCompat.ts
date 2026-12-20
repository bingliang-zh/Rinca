/**
 * Anthropic Messages content compatibility for self-host upstreams.
 *
 * Self-host `/messages` upstreams (vLLM behind an Anthropic compatibility
 * shim) validate `content` as `string | AnthropicContentBlock[]` where the
 * block union predates the `document` block that newer Claude Code clients
 * use to attach files (user-visible: "Prompt is too long" — the client's
 * mislabel of the upstream 400 `Input should be a valid string` at
 * `('body','messages',N,'content','str')`, 2026-08-28 VS Code e2e).
 *
 * The hub forwards provider bodies transparently by design, so for
 * self-host routes `document` blocks are degraded into `text` blocks right
 * before dispatch. Every other block type is passed through untouched; when
 * a document carries no inline text we keep a visible placeholder so the
 * model still knows an attachment was intended.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const TEXTUAL_MEDIA_TYPES = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
]);

function textualMediaTypesAccept(mediaType: unknown): boolean {
  return typeof mediaType === 'string' && (mediaType.startsWith('text/') || TEXTUAL_MEDIA_TYPES.has(mediaType));
}

export function documentBlockToTextBlock(block: Record<string, unknown>): Record<string, unknown> {
  const source = isRecord(block.source) ? block.source : {};
  const title = typeof block.title === 'string' && block.title.trim() !== '' ? block.title.trim() : undefined;
  const prefix = title ? `# ${title}\n` : '';
  const placeholder = (): string => `[Attached document${title ? ` "${title}"` : ''} was not inlined as text]`;

  const data = source.data;
  if (source.type === 'text' && typeof data === 'string') {
    return { type: 'text', text: prefix + data };
  }
  if (source.type === 'base64' && typeof data === 'string' && textualMediaTypesAccept(source.media_type)) {
    return { type: 'text', text: prefix + Buffer.from(data, 'base64').toString('utf8') };
  }
  if (typeof source.url === 'string' && source.url !== '') {
    return { type: 'text', text: `${prefix}[Attached document${title ? ` "${title}"` : ''} from ${source.url} was not fetched]` };
  }
  return { type: 'text', text: prefix + placeholder() };
}

export function flattenAttachedDocuments(requestBody: unknown): unknown {
  if (!isRecord(requestBody) || !Array.isArray(requestBody.messages)) return requestBody;

  let changed = false;
  const messages = requestBody.messages.map((message: unknown) => {
    if (!isRecord(message) || !Array.isArray(message.content)) return message;
    let messageChanged = false;
    const content = message.content.map((block: unknown) => {
      if (isRecord(block) && block.type === 'document') {
        messageChanged = true;
        return documentBlockToTextBlock(block);
      }
      return block;
    });
    if (messageChanged) {
      changed = true;
      return { ...message, content };
    }
    return message;
  });

  return changed ? { ...requestBody, messages } : requestBody;
}

const INSTRUCTION_ROLES = new Set(['developer', 'system']);

/**
 * Extract the text payload of a Codex instruction (developer/system) message.
 *
 * The Responses API models `developer` as the system-instruction role
 * (instructions given with `developer`/`system` take precedence over `user`
 * content), and codex renders every system-prompt fragment — skills,
 * AGENTS.md, memory, permissions, environments — as `input` message items with
 * `role: "developer"`. `content` is therefore a `string` or a list of
 * `input_text`/`text` blocks.
 */
function messageInstructionText(item: Record<string, unknown>): string {
  const content = item.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const texts = content.flatMap((block: unknown) => {
    if (!isRecord(block) || (block.type !== 'input_text' && block.type !== 'text')) return [];
    return typeof block.text === 'string' ? [block.text] : [];
  });
  return texts.join('\n');
}

/**
 * Normalize the Responses input accepted by the self-host vLLM adapter.
 *
 * Codex sends the system prompt in two Responses slots at once: the top-level
 * `instructions` string ("You are Codex, a coding agent.") and leading
 * `input` messages with `role: "developer"` (skills/AGENTS.md/etc.). Strict
 * self-host adapters (Qwen NVFP4 vLLM) reject `developer` as an unexpected
 * role and, when `instructions` is present, reject any `system` input message
 * too ("System message must be at the beginning."). Both slots are the same
 * system-prompt content in the Responses API, so when the body carries a
 * non-empty `instructions` the leading developer/system messages are folded
 * into it (text appended) and removed from `input` — a pure relocation that
 * leaves every other field, user/assistant/tool content and `additional_tools`
 * untouched. Without `instructions` the historical developer -> system
 * conversion is kept, which strict adapters accept as a leading system
 * message.
 */
export function normalizeSelfHostResponsesRequest(requestBody: unknown): unknown {
  if (!isRecord(requestBody) || !Array.isArray(requestBody.input)) return requestBody;

  const hasInstructions = typeof requestBody.instructions === 'string'
    && requestBody.instructions.trim() !== '';

  if (hasInstructions) {
    let changed = false;
    let instructions = requestBody.instructions as string;
    let folding = true;
    const input: unknown[] = [];
    for (const item of requestBody.input) {
      const isInstructionMessage = folding
        && isRecord(item)
        && item.type === 'message'
        && typeof item.role === 'string'
        && INSTRUCTION_ROLES.has(item.role);
      if (isInstructionMessage) {
        const text = messageInstructionText(item);
        if (text.trim() !== '') {
          instructions = instructions.trim() === ''
            ? text.trim()
            : `${instructions}\n\n${text.trim()}`;
          changed = true;
          continue;
        }
      }
      folding = false;
      input.push(item);
    }
    return changed ? { ...requestBody, instructions, input } : requestBody;
  }

  let changed = false;
  const input = requestBody.input.map((item: unknown) => {
    if (
      !isRecord(item)
      || item.type === 'additional_tools'
      || item.role !== 'developer'
    ) {
      return item;
    }
    changed = true;
    return { ...item, role: 'system' };
  });

  return changed ? { ...requestBody, input } : requestBody;
}
/**
 * Strip OpenAI-style `encrypted_content` blobs from Responses input items for
 * self-host vLLM upstreams.
 *
 * Clients that replay a Codex/OpenAI conversation (e.g. Hermes after a
 * mid-session model switch) re-send assistant `reasoning` input items exactly
 * as the minting endpoint returned them, including the `encrypted_content`
 * blob. A blob is sealed to the endpoint that minted it (e.g. the Codex
 * backend behind the relay), so a local model can neither decrypt nor use it:
 * vLLM rejects the request with HTTP 400 "Encrypted content is not
 * supported.". Drop ONLY the `encrypted_content` field from `input` items
 * before dispatch; every other field (`type`, `id`, `summary`, `content`,
 * `status`, ...) and the item itself are preserved, and a body without the
 * field is returned unchanged.
 */
export function stripSelfHostEncryptedContent(requestBody: unknown): unknown {
  if (!isRecord(requestBody) || !Array.isArray(requestBody.input)) return requestBody;

  let changed = false;
  const input = requestBody.input.map((item: unknown) => {
    if (!isRecord(item) || !('encrypted_content' in item)) return item;
    changed = true;
    const copy: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(item)) {
      if (key !== 'encrypted_content') copy[key] = value;
    }
    return copy;
  });

  return changed ? { ...requestBody, input } : requestBody;
}

/**
 * Remove all `reasoning` input items from a Responses request for self-host
 * vLLM upstreams.
 *
 * The deployed vLLM 0.29.0 Responses adapter only accepts the narrow
 * `{ type: "reasoning", id, summary }` input-item shape: a bare
 * `{ type, id }` item, and items carrying `content` (e.g. the local model's
 * own `reasoning_text` shape) or `encrypted_content`, fail its Pydantic
 * validation with a 400. Replayed multi-turn conversations — a Codex/OpenAI
 * session continued against a local model after a mid-session switch, or a
 * local-model session replayed onto another local model — carry exactly
 * those rejected shapes, and the hub cannot recover the dropped payloads
 * anyway (an encrypted blob is sealed to the minting endpoint, and plain
 * reasoning text has no input-side schema slot on this adapter). Dropping
 * the whole item keeps the adapter's input validation happy while the
 * conversation's messages and tool exchanges stay intact. Every other
 * input-item type is preserved, and a body without reasoning items is
 * returned unchanged.
 */
export function stripSelfHostReasoningItems(requestBody: unknown): unknown {
  if (!isRecord(requestBody) || !Array.isArray(requestBody.input)) return requestBody;

  const kept = requestBody.input.filter((item: unknown) => !isRecord(item) || item.type !== 'reasoning');
  if (kept.length === requestBody.input.length) return requestBody;
  return { ...requestBody, input: kept };
}

/**
 * Convert Codex `custom_tool_call` / `custom_tool_call_output` input items to
 * the native Responses function-call pair for self-host vLLM upstreams.
 *
 * The deployed vLLM 0.29.0 Responses adapter has no handler for the Codex
 * custom tool item types and crashes while mapping them to chat messages
 * (it reads a `role` field the item does not carry), surfacing as HTTP 500
 * `{"error":{"message":"'role'"}}`, which the Codex client reports as
 * "stream disconnected before completion: 'role'". The native
 * `function_call` / `function_call_output` pair is the same call-and-result
 * contract in Responses vocabulary the adapter understands, so each custom
 * item is re-shape-cast to it:
 *
 * - `custom_tool_call` becomes `function_call` with `arguments` set to the
 *   original `input` string verbatim, or to the JSON serialization of an
 *   object `input`;
 * - `custom_tool_call_output` becomes `function_call_output` with `output`
 *   kept verbatim when it is a string, otherwise JSON-serialized.
 *
 * `call_id`/`id` and the tool `name` are preserved so the result still pairs
 * with its call. Every other input item (including native `function_call`
 * pairs) is untouched, the top-level `tools` array is forwarded as-is, and a
 * body without custom tool items is returned unchanged.
 */
export function convertSelfHostCustomToolCalls(requestBody: unknown): unknown {
  if (!isRecord(requestBody) || !Array.isArray(requestBody.input)) return requestBody;

  let changed = false;
  const input = requestBody.input.map((item: unknown) => {
    if (!isRecord(item)) return item;
    if (item.type === 'custom_tool_call') {
      changed = true;
      const { input: rawArguments, ...rest } = item;
      const argumentsText = typeof rawArguments === 'string'
        ? rawArguments
        : (rawArguments === undefined || rawArguments === null ? '' : JSON.stringify(rawArguments));
      return { ...rest, type: 'function_call', arguments: argumentsText };
    }
    if (item.type === 'custom_tool_call_output') {
      changed = true;
      const { output: rawOutput, ...rest } = item;
      const outputText = typeof rawOutput === 'string'
        ? rawOutput
        : (rawOutput === undefined || rawOutput === null ? '' : JSON.stringify(rawOutput));
      return { ...rest, type: 'function_call_output', output: outputText };
    }
    return item;
  });

  return changed ? { ...requestBody, input } : requestBody;
}
