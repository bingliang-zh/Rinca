import { buildCodexModelCatalog, toCodexCatalogWireModel } from './codexCatalog';
export type ModelsApiValidationStatus = 'pass' | 'warning' | 'fail';
export interface ModelsApiValidation { status: ModelsApiValidationStatus; reason: string }
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Compare the client format against the same response's canonical facts. */
export function validateCodexModelsApiPayload(payload: unknown): ModelsApiValidation {
  if (!isRecord(payload) || !Array.isArray(payload.data) || !Array.isArray(payload.models)
    || payload.data.some(row => !isRecord(row) || typeof row.id !== 'string' || !Array.isArray(row.supported_endpoints))) {
    return { status: 'fail', reason: 'The models API must contain valid canonical data and Codex models arrays.' };
  }
  const expected = buildCodexModelCatalog(payload.data).map(toCodexCatalogWireModel);
  if (expected.length !== payload.models.length) {
    return { status: 'fail', reason: 'Codex model ids do not match the canonical Responses-capable rows.' };
  }
  const fields = ['slug', 'display_name', 'description', 'visibility', 'supported_reasoning_levels', 'default_reasoning_level', 'context_window', 'max_context_window', 'input_modalities'] as const;
  for (let index = 0; index < expected.length; index += 1) {
    const actual = payload.models[index];
    if (!isRecord(actual)) return { status: 'fail', reason: 'Malformed Codex model row.' };
    for (const field of fields) {
      if (JSON.stringify(actual[field]) !== JSON.stringify(expected[index][field])) {
        return { status: 'fail', reason: `Codex ${expected[index].slug} ${field} differs from canonical upstream facts.` };
      }
    }
  }
  return expected.length
    ? { status: 'pass', reason: `Validated upstream model facts for ${expected.length} Codex model(s).` }
    : { status: 'warning', reason: 'The canonical catalog contains no Responses-capable models.' };
}

/** Fetch and validate the Hub's authenticated Codex model API. */
export async function fetchAndValidateCodexModelsApi(
  hubBaseUrl: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<ModelsApiValidation> {
  const url = `${hubBaseUrl.replace(/\/+$/, '')}/api/v1/models`;
  const response = await fetch(url, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    signal,
  });
  if (!response.ok) {
    return {
      status: 'fail',
      reason: `GET /api/v1/models returned HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}.`,
    };
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return {
      status: 'fail',
      reason: 'GET /api/v1/models returned a non-JSON response.',
    };
  }
  return validateCodexModelsApiPayload(payload);
}
