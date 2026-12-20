function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export interface RequestMetadata extends Record<string, unknown> {
  reasoning_effort?: unknown;
  reasoning?: unknown;
  thinking?: unknown;
  output_config?: unknown;
}

export function extractReasoningEffort(body: unknown): string | null {
  if (!isRecord(body)) return null;

  const flat = nonEmptyString(body.reasoning_effort);
  if (flat) return flat;

  const reasoning = isRecord(body.reasoning) ? body.reasoning : null;
  const nested = reasoning ? nonEmptyString(reasoning.effort) : null;
  if (nested) return nested;

  const outputConfig = isRecord(body.output_config) ? body.output_config : null;
  const outputConfigFlat = outputConfig ? nonEmptyString(outputConfig.reasoning_effort) : null;
  if (outputConfigFlat) return outputConfigFlat;

  const outputConfigEffort = outputConfig ? nonEmptyString(outputConfig.effort) : null;
  return outputConfigEffort;
}

function booleanValue(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function disabledString(value: unknown): boolean | null {
  const text = nonEmptyString(value);
  if (!text) return null;
  return ['disabled', 'off', 'none', 'false'].includes(text.toLowerCase()) ? false : true;
}

export function extractReasoningEnabled(body: unknown): boolean | null {
  if (!isRecord(body)) return null;

  const reasoning = isRecord(body.reasoning) ? body.reasoning : null;
  const reasoningEnabled = reasoning ? booleanValue(reasoning.enabled) : null;
  if (reasoningEnabled !== null) return reasoningEnabled;

  const thinking = body.thinking;
  if (isRecord(thinking)) {
    const enabled = booleanValue(thinking.enabled);
    if (enabled !== null) return enabled;
    const byType = disabledString(thinking.type);
    if (byType !== null) return byType;
    return true;
  }
  const thinkingBool = booleanValue(thinking);
  if (thinkingBool !== null) return thinkingBool;
  const thinkingString = disabledString(thinking);
  if (thinkingString !== null) return thinkingString;

  if (reasoning) {
    if (nonEmptyString(reasoning.effort)?.toLowerCase() === 'none') return false;
    return true;
  }
  const effort = extractReasoningEffort(body);
  if (effort?.toLowerCase() === 'none') return false;
  if (effort) return true;
  return null;
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function includeMetadataValue(key: string, value: unknown): boolean {
  if (key === 'reasoning_effort') return nonEmptyString(value) !== null;
  if (typeof value === 'string') return nonEmptyString(value) !== null;
  if (typeof value === 'boolean') return true;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return value !== null && value !== undefined;
}

export function requestMetadataFromBody(body: unknown): RequestMetadata | null {
  if (!isRecord(body)) return null;
  const metadata: RequestMetadata = {};
  for (const key of ['reasoning_effort', 'reasoning', 'thinking', 'output_config'] as const) {
    if (hasOwn(body, key) && includeMetadataValue(key, body[key])) {
      metadata[key] = body[key];
    }
  }
  return Object.keys(metadata).length > 0 ? metadata : null;
}
