export type AzureModelEndpointPath = '/chat/completions' | '/responses';

export interface AzureModelMetadataEntry {
  /** Exact `id` returned by Azure's data-plane `/models/{deploymentName}` API. */
  modelId: string;
  deploymentName: string;
  modelVersion: string;
  modelFormat: 'OpenAI' | 'xAI';
  catalogAssetId: string;
  supportedEndpoints: readonly AzureModelEndpointPath[];
  /** Only verified facts are included in this public metadata projection. */
  publicMetadata: Readonly<Record<string, unknown>>;
}

/**
 * Foundry deployment and catalog records were checked on 2026-10-31. Parameter
 * data comes from the Playground for Grok/6.1-sol and the saved Foundry HAR
 * modelConfig response for Luna (2026-10-30). Chat Completions and Responses
 * reasoning values were also exercised against the configured Azure resource
 * on 2026-10-31. The table is keyed by the ID returned from the data-plane
 * models lookup, never by a guessed deployment alias.
 * Unknown fields stay absent instead of being copied from another model family.
 */
export const AZURE_MODEL_METADATA_BY_ID: Readonly<Record<string, AzureModelMetadataEntry>> = {
  'grok-4.7': {
    modelId: 'grok-4.7',
    deploymentName: 'grok-4.7',
    modelVersion: '1',
    modelFormat: 'xAI',
    catalogAssetId: 'azureml://registries/azureml-xai/models/grok-4.7/versions/1',
    // Azure's catalog record omits Responses, but both APIs succeeded against
    // this deployment. Live Responses also accepts xhigh despite the Learn page
    // listing only low/medium/high for that endpoint.
    supportedEndpoints: ['/chat/completions', '/responses'],
    publicMetadata: {
      name: 'grok-4.7',
      display_name: 'grok-4.7',
      owned_by: 'xAI',
      input_modalities: ['text', 'image'],
      capabilities: {
        supports: {
          input_images: true,
          reasoning_effort: ['low', 'medium', 'high', 'xhigh'],
          reasoning_effort_by_endpoint: {
            '/chat/completions': ['low', 'medium', 'high', 'xhigh'],
            '/responses': ['low', 'medium', 'high', 'xhigh'],
          },
          streaming: true,
          tool_calling_by_endpoint: { '/chat/completions': true, '/responses': true },
        },
      },
      // Responses echoes medium when effort is omitted; use it as the Hub default.
      default_reasoning_level: 'medium',
      context_length: 500000,
      // Foundry slider 32768 is a UI bound; the live API accepts larger values.
      // No separately verified hard output maximum is advertised for Grok.
    },
  },
  'gpt-6.1-sol-2026-09-29': {
    modelId: 'gpt-6.1-sol-2026-09-29',
    deploymentName: 'gpt-6.1-sol',
    modelVersion: '2026-09-29',
    modelFormat: 'OpenAI',
    catalogAssetId: 'azureml://registries/azure-openai/models/gpt-6.1-sol/versions/2026-09-29',
    supportedEndpoints: ['/chat/completions', '/responses'],
    publicMetadata: {
      name: 'gpt-6.1-sol',
      display_name: 'gpt-6.1-sol',
      owned_by: 'OpenAI',
      input_modalities: ['text', 'image'],
      capabilities: {
        supports: {
          input_images: true,
          reasoning_effort: ['xhigh', 'high', 'medium', 'low'],
          reasoning_effort_by_endpoint: {
            '/chat/completions': ['low', 'medium', 'high', 'xhigh'],
            '/responses': ['low', 'medium', 'high', 'xhigh', 'max'],
          },
          streaming: true,
          tool_calling_by_endpoint: { '/chat/completions': false, '/responses': true },
        },
      },
      // Responses echoes medium when effort is omitted; use it as the Hub default.
      default_reasoning_level: 'medium',
      context_length: 1050000,
      limits: { max_input_tokens: 922000, max_output_tokens: 128000 },
    },
  },
  'gpt-6-luna-2026-09-22': {
    modelId: 'gpt-6-luna-2026-09-22',
    deploymentName: 'gpt-6-luna',
    modelVersion: '2026-09-22',
    modelFormat: 'OpenAI',
    catalogAssetId: 'azureml://registries/azure-openai/models/gpt-6-luna/versions/2026-09-22',
    supportedEndpoints: ['/chat/completions', '/responses'],
    publicMetadata: {
      name: 'gpt-6-luna',
      display_name: 'gpt-6-luna',
      owned_by: 'OpenAI',
      input_modalities: ['text', 'image'],
      capabilities: {
        supports: {
          input_images: true,
          reasoning_effort: ['xhigh', 'high', 'medium', 'low', 'none'],
          reasoning_effort_by_endpoint: {
            '/chat/completions': ['low', 'medium', 'high', 'xhigh', 'none'],
            '/responses': ['low', 'medium', 'high', 'xhigh', 'none', 'max'],
          },
          streaming: true,
          tool_calling_by_endpoint: { '/chat/completions': true, '/responses': true },
          tool_calling_reasoning_effort_by_endpoint: { '/chat/completions': ['none'] },
        },
      },
      // Responses echoes medium when effort is omitted; use it as the Hub default.
      default_reasoning_level: 'medium',
      context_length: 1050000,
      limits: { max_input_tokens: 922000, max_output_tokens: 128000 },
    },
  },
};
