import { LLM_PROVIDERS, llmProviderName } from './providerTypes';
import { CODEX_ROW_DEFAULT_CONTEXT_FIELDS, CODEX_ROW_MAX_CONTEXT_FIELDS,
  type CodexCatalogWireModel } from './codexSetup';
export { toCodexCatalogWireModel, type CodexCatalogWireModel } from './codexSetup';

export interface CodexReasoningLevel { effort: string; description: string }
export type CodexModelCatalogEntry = CodexCatalogWireModel;
type Row = Record<string, unknown>;
const record = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};

function levels(value: unknown): CodexReasoningLevel[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => {
    const entry = record(item);
    const effort = typeof item === 'string' ? item : entry.effort;
    return typeof effort === 'string' && effort.length > 0
      ? [{ effort, description: typeof entry.description === 'string' ? entry.description : '' }] : [];
  });
}

function reasoning(row: Row): CodexReasoningLevel[] {
  const supports = record(record(row.capabilities).supports);
  if (supports.reasoning_effort_by_endpoint !== undefined) {
    const descriptions = new Map(levels(row.supported_reasoning_levels).map(level => [level.effort, level.description]));
    return levels(record(supports.reasoning_effort_by_endpoint)['/responses']).map(level => ({
      ...level, description: level.description || descriptions.get(level.effort) || '',
    }));
  }
  return levels(row.supported_reasoning_levels ?? supports.reasoning_effort);
}

function positiveAt(row: Row, fields: readonly string[]): number | undefined {
  for (const path of fields) {
    let value: unknown = row;
    for (const part of path.split('.')) value = record(value)[part];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  }
  return undefined;
}

function modalities(row: Row): string[] {
  const declared = row.input_modalities ?? row.modalities ?? row.supported_modalities;
  const values = Array.isArray(declared) ? declared.filter((value): value is string => typeof value === 'string') : [];
  const supports = record(record(row.capabilities).supports);
  if (supports.input_images_by_endpoint !== undefined) {
    const images = record(supports.input_images_by_endpoint)['/responses'];
    return [...new Set([...values.filter(value => value !== 'image'), ...(images === true ? ['text', 'image'] : [])])];
  }
  return [...new Set([...values, ...(supports.input_images === true || supports.vision === true ? ['text', 'image'] : [])])];
}

/** Format the authorized canonical rows for Codex; never infer model capabilities. */
export function buildCodexModelCatalog(rows: readonly unknown[]): CodexModelCatalogEntry[] {
  const result: CodexModelCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const raw of rows) {
    const row = record(raw);
    const id = typeof row.id === 'string' ? row.id : '';
    const endpoints = Array.isArray(row.supported_endpoints) ? row.supported_endpoints : [];
    const responses = endpoints.some(endpoint => {
      if (typeof endpoint === 'string') return endpoint === '/responses' || endpoint === '/v1/responses';
      const value = record(endpoint);
      return (value.path === '/responses' || value.path === '/v1/responses')
        && (value.protocol == null || value.protocol === 'openai-responses');
    });
    if (!id.trim() || !responses) continue;
    const provider = typeof row.provider === 'string' ? row.provider : '';
    const qualified = LLM_PROVIDERS.some(value => value === provider) ? `${provider}/${id}` : id;
    const identity = JSON.stringify([provider, id]);
    if (seen.has(identity)) continue;
    const duplicate = result.some(model => model.slug === id);
    const slug = duplicate ? qualified : id;
    if (result.some(model => model.slug === slug)) continue;
    seen.add(identity);
    const name = typeof row.display_name === 'string' && row.display_name.trim() ? row.display_name
      : typeof row.name === 'string' && row.name.trim() ? row.name : id;
    const source = llmProviderName(provider);
    const description = typeof row.description === 'string' && row.description.trim()
      ? row.description : source ? `${source} · ${name}` : name;
    const efforts = reasoning(row);
    const defaultEffort = typeof row.default_reasoning_level === 'string'
      && efforts.some(level => level.effort === row.default_reasoning_level) ? row.default_reasoning_level : undefined;
    const window = positiveAt(row, CODEX_ROW_DEFAULT_CONTEXT_FIELDS) ?? positiveAt(row, CODEX_ROW_MAX_CONTEXT_FIELDS);
    const max = positiveAt(row, CODEX_ROW_MAX_CONTEXT_FIELDS) ?? window;
    result.push({
      slug,
      display_name: duplicate ? `${name} (${source})` : name,
      description,
      ...(defaultEffort !== undefined ? { default_reasoning_level: defaultEffort } : {}),
      supported_reasoning_levels: efforts,
      // Required client-envelope scaffolding, not model capability defaults.
      shell_type: 'shell_command', visibility: 'list', supported_in_api: true,
      priority: result.length, base_instructions: '', support_verbosity: false,
      truncation_policy: { mode: 'tokens', limit: 10000 }, experimental_supported_tools: [],
      ...(window !== undefined ? { context_window: max ? Math.min(window, max) : window } : {}),
      ...(max !== undefined ? { max_context_window: max } : {}),
      input_modalities: modalities(row),
    });
  }
  return result;
}
