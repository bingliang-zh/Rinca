import type { ProviderModel, ModelEndpointPath } from './providerCatalog';

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The effort tiers the catalog advertises for one endpoint of one model. */
function declaredEfforts(model: ProviderModel, path: ModelEndpointPath): string[] {
  const supports = record(record(model.capabilities).supports);
  const byEndpoint = supports.reasoning_effort_by_endpoint;
  const values = byEndpoint && typeof byEndpoint === 'object' && !Array.isArray(byEndpoint)
    ? record(byEndpoint)[path]
    : Array.isArray(model.supported_reasoning_levels) ? model.supported_reasoning_levels
      : supports.reasoning_effort;
  if (!Array.isArray(values)) return [];
  return values.flatMap(value => {
    const effort = typeof value === 'string' ? value : record(value).effort;
    return typeof effort === 'string' ? [effort.trim()] : [];
  });
}

export function modelThinkingOffMode(model: ProviderModel, path: ModelEndpointPath, provider = String(model.provider ?? '')): 'none' | 'deepseek' | 'omit' | 'anthropic-disabled' | 'anthropic-between-tools' | undefined {
  if (provider === 'deepseek') return 'deepseek';
  if (path === '/messages') {
    // Declaring a none tier is the whole capability claim: the caller then sends
    // its API's standard off field, and the compatibility layer absorbs an
    // engine that cannot consume it. No tiers means no control, so the request
    // sends no reasoning field (spec 60 "Standard Request Contract").
    if (provider === 'self-host') return declaredEfforts(model, path).includes('none') ? 'none' : 'omit';
    const id = model.id.toLowerCase();
    if (id.startsWith('claude-sonnet-5.5')) return 'anthropic-between-tools';
    if (id === 'claude-opus-5' || id === 'claude-sonnet-5' || id.startsWith('claude-haiku-5.5')) return 'anthropic-disabled';
    if (/claude-(?:fable|mythos)-5|claude-opus-5[.]5/i.test(model.id)) return undefined;
    return 'omit';
  }
  const values = declaredEfforts(model, path);
  // An empty declaration is the operator's "this endpoint is served but its
  // effort is not controllable", so no reasoning field is sent. Otherwise off
  // is the standard off field of the OpenAI API in use, whether or not the
  // catalog advertised a none tier (spec 60 "Standard Request Contract").
  if (values.length === 0) return 'omit';
  return 'none';
}
