export function selectModels(data, modelId, defaultModel = '') {
  const supportsResponses = model => !model.supported_endpoints ||
    model.supported_endpoints.some(endpoint => endpoint.path === '/responses');
  if (String(modelId || '').trim().toLowerCase() === 'default') {
    const resolved = String(defaultModel || '').trim();
    if (!resolved) throw new Error('Hub default model is not configured; set a default LLM model in Hub Admin or pass --model / STORYBOOK_AI_MODEL');
    const match = data.filter(supportsResponses).find(model => model.id === resolved);
    if (!match) throw new Error(`Hub default Responses model not found in catalog: ${resolved}`);
    return [{ ...match, requestModel: 'default' }];
  }
  const candidates = data.filter(model => ['self-host', 'selfhost'].includes(String(model.provider || '').toLowerCase()) && supportsResponses(model));
  if (modelId) {
    const match = candidates.find(model => model.id === modelId);
    if (!match) throw new Error(`Self-host Responses model not found: ${modelId}`);
    return [match];
  }
  if (!candidates.length) throw new Error('No self-host models supporting Responses found in the Hub catalog');
  return candidates;
}

export function reasoningEffort(candidate, requested) {
  const levels = candidate.capabilities?.supports?.reasoning_effort_by_endpoint?.['/responses'] ||
    candidate.capabilities?.supports?.reasoning_effort || candidate.supported_reasoning_levels;
  const available = Array.isArray(levels) ? levels.map(level => typeof level === 'string' ? level : level.effort) : [];
  if (requested) {
    if (available.length && !available.includes(requested)) throw new Error(`Reasoning effort ${requested} is not supported by ${candidate.id}`);
    return requested;
  }
  return ['ultra', 'max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'none'].find(level => available.includes(level)) || available.at(-1) || 'xhigh';
}
