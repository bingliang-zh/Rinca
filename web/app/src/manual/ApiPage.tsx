import styles from '../manual.module.css';
import {
  PageBody,
} from '@hub/shared';
import { NavLink, Navigate, useParams } from 'react-router-dom';
import { useT } from '../i18n/i18n';
import { CopyBlock } from './Code';

type RequiredKind = 'yes' | 'no' | 'conditional';
type ApiProtocol = 'chat' | 'responses' | 'images';

interface ApiField {
  name: string;
  required: RequiredKind;
  type: string;
  noteKey: string;
}

interface ApiTab {
  id: ApiProtocol;
  path: string;
  labelKey: string;
  officialUrl: string;
}

const API_TABS: ApiTab[] = [
  { id: 'chat', path: '/manual/api/chat', labelKey: 'manual.api.tab.chat', officialUrl: 'https://platform.openai.com/docs/api-reference/chat' },
  { id: 'responses', path: '/manual/api/responses', labelKey: 'manual.api.tab.responses', officialUrl: 'https://platform.openai.com/docs/api-reference/responses' },
  { id: 'images', path: '/manual/api/images', labelKey: 'manual.api.tab.images', officialUrl: 'https://learn.microsoft.com/en-us/azure/ai-foundry/openai/how-to/dall-e?tabs=dalle-3' },
];
const RESPONSES_PROTOCOL: ApiProtocol = 'responses';
const IMAGES_PROTOCOL: ApiProtocol = 'images';
const CHAT_PROTOCOL: ApiProtocol = 'chat';

const ANTHROPIC_MESSAGES_URL = 'https://docs.anthropic.com/en/api/messages';

const MESSAGES_FIELDS: ApiField[] = [
  { name: 'model', required: 'yes', type: 'string', noteKey: 'manual.api.messages.model' },
  { name: 'messages', required: 'yes', type: 'array', noteKey: 'manual.api.messages.messages' },
  { name: 'max_tokens', required: 'yes', type: 'integer', noteKey: 'manual.api.messages.maxTokens' },
  { name: 'system', required: 'no', type: 'string | array', noteKey: 'manual.api.messages.system' },
  { name: 'stream', required: 'no', type: 'boolean', noteKey: 'manual.api.messages.stream' },
  { name: 'temperature', required: 'no', type: 'number', noteKey: 'manual.api.messages.temperature' },
  { name: 'top_p', required: 'no', type: 'number', noteKey: 'manual.api.messages.topP' },
  { name: 'top_k', required: 'no', type: 'integer', noteKey: 'manual.api.messages.topK' },
  { name: 'stop_sequences', required: 'no', type: 'string[]', noteKey: 'manual.api.messages.stopSequences' },
  { name: 'tools', required: 'no', type: 'array', noteKey: 'manual.api.messages.tools' },
  { name: 'tool_choice', required: 'no', type: 'object', noteKey: 'manual.api.messages.toolChoice' },
  { name: 'thinking', required: 'no', type: 'object', noteKey: 'manual.api.messages.thinking' },
  { name: 'metadata', required: 'no', type: 'object', noteKey: 'manual.api.messages.metadata' },
];

const ANTHROPIC_MESSAGE_FIELDS: ApiField[] = [
  { name: 'role', required: 'yes', type: 'string', noteKey: 'manual.api.messages.role' },
  { name: 'content', required: 'yes', type: 'string | array', noteKey: 'manual.api.messages.content' },
];

const CHAT_FIELDS: ApiField[] = [
  { name: 'model', required: 'yes', type: 'string', noteKey: 'manual.api.chat.model' },
  { name: 'messages', required: 'yes', type: 'array', noteKey: 'manual.api.chat.messages' },
  { name: 'stream', required: 'no', type: 'boolean', noteKey: 'manual.api.chat.stream' },
  { name: 'stream_options', required: 'no', type: 'object', noteKey: 'manual.api.chat.streamOptions' },
  { name: 'max_tokens', required: 'no', type: 'integer', noteKey: 'manual.api.chat.maxTokens' },
  { name: 'max_completion_tokens', required: 'no', type: 'integer', noteKey: 'manual.api.chat.maxCompletionTokens' },
  { name: 'temperature', required: 'no', type: 'number', noteKey: 'manual.api.chat.temperature' },
  { name: 'top_p', required: 'no', type: 'number', noteKey: 'manual.api.chat.topP' },
  { name: 'n', required: 'no', type: 'integer', noteKey: 'manual.api.chat.n' },
  { name: 'stop', required: 'no', type: 'string | string[]', noteKey: 'manual.api.chat.stop' },
  { name: 'presence_penalty', required: 'no', type: 'number', noteKey: 'manual.api.chat.presencePenalty' },
  { name: 'frequency_penalty', required: 'no', type: 'number', noteKey: 'manual.api.chat.frequencyPenalty' },
  { name: 'seed', required: 'no', type: 'integer', noteKey: 'manual.api.chat.seed' },
  { name: 'tools', required: 'no', type: 'array', noteKey: 'manual.api.chat.tools' },
  { name: 'tool_choice', required: 'no', type: 'string | object', noteKey: 'manual.api.chat.toolChoice' },
  { name: 'parallel_tool_calls', required: 'no', type: 'boolean', noteKey: 'manual.api.chat.parallelTools' },
  { name: 'response_format', required: 'no', type: 'object', noteKey: 'manual.api.chat.responseFormat' },
  { name: 'reasoning_effort', required: 'no', type: 'string', noteKey: 'manual.api.chat.reasoning' },
  { name: 'include_reasoning', required: 'no', type: 'boolean', noteKey: 'manual.api.chat.includeReasoning' },
  { name: 'thinking_token_budget', required: 'no', type: 'integer', noteKey: 'manual.api.chat.thinkingBudget' },
];

const MESSAGE_FIELDS: ApiField[] = [
  { name: 'role', required: 'yes', type: 'string', noteKey: 'manual.api.message.role' },
  { name: 'content', required: 'conditional', type: 'string | array', noteKey: 'manual.api.message.content' },
  { name: 'name', required: 'no', type: 'string', noteKey: 'manual.api.message.name' },
  { name: 'tool_calls', required: 'no', type: 'array', noteKey: 'manual.api.message.toolCalls' },
  { name: 'tool_call_id', required: 'no', type: 'string', noteKey: 'manual.api.message.toolCallId' },
];

const RESPONSES_FIELDS: ApiField[] = [
  { name: 'model', required: 'yes', type: 'string', noteKey: 'manual.api.responses.model' },
  { name: 'input', required: 'yes', type: 'string | array', noteKey: 'manual.api.responses.input' },
  { name: 'stream', required: 'no', type: 'boolean', noteKey: 'manual.api.responses.stream' },
  { name: 'max_output_tokens', required: 'no', type: 'integer', noteKey: 'manual.api.responses.maxOutputTokens' },
  { name: 'reasoning', required: 'no', type: 'object', noteKey: 'manual.api.responses.reasoning' },
  { name: 'reasoning.effort', required: 'no', type: 'string', noteKey: 'manual.api.responses.effort' },
  { name: 'tools', required: 'no', type: 'array', noteKey: 'manual.api.responses.tools' },
  { name: 'previous_response_id', required: 'no', type: 'string', noteKey: 'manual.api.responses.previousResponse' },
];

const IMAGE_GENERATION_FIELDS: ApiField[] = [
  { name: 'prompt', required: 'yes', type: 'string', noteKey: 'manual.api.images.prompt' },
  { name: 'model', required: 'no', type: 'string', noteKey: 'manual.api.images.model' },
  { name: 'n', required: 'no', type: 'integer', noteKey: 'manual.api.images.n' },
  { name: 'size', required: 'no', type: 'string', noteKey: 'manual.api.images.size' },
  { name: 'quality', required: 'no', type: 'string', noteKey: 'manual.api.images.quality' },
  { name: 'output_format', required: 'no', type: 'string', noteKey: 'manual.api.images.outputFormat' },
  { name: 'output_compression', required: 'no', type: 'integer', noteKey: 'manual.api.images.outputCompression' },
  { name: 'background', required: 'no', type: 'string', noteKey: 'manual.api.images.background' },
  { name: 'moderation', required: 'no', type: 'string', noteKey: 'manual.api.images.moderation' },
  { name: 'stream', required: 'no', type: 'boolean', noteKey: 'manual.api.images.stream' },
  { name: 'partial_images', required: 'no', type: 'integer', noteKey: 'manual.api.images.partialImages' },
];

const IMAGE_EDIT_FIELDS: ApiField[] = [
  { name: 'image', required: 'yes', type: 'file', noteKey: 'manual.api.edits.image' },
  { name: 'prompt', required: 'yes', type: 'string', noteKey: 'manual.api.edits.prompt' },
  { name: 'model', required: 'conditional', type: 'string', noteKey: 'manual.api.edits.model' },
  { name: 'n', required: 'no', type: 'integer', noteKey: 'manual.api.edits.n' },
  { name: 'size', required: 'no', type: 'string', noteKey: 'manual.api.edits.size' },
  { name: 'quality', required: 'no', type: 'string', noteKey: 'manual.api.edits.quality' },
  { name: 'output_format', required: 'no', type: 'string', noteKey: 'manual.api.edits.outputFormat' },
  { name: 'output_compression', required: 'no', type: 'integer', noteKey: 'manual.api.edits.outputCompression' },
  { name: 'background', required: 'no', type: 'string', noteKey: 'manual.api.edits.background' },
  { name: 'moderation', required: 'no', type: 'string', noteKey: 'manual.api.edits.moderation' },
];

function ApiFieldTable({ fields, t }: { fields: ApiField[]; t: (key: string) => string }) {
  const requiredLabels: Record<RequiredKind, string> = {
    yes: t('manual.api.required.yes'),
    no: t('manual.api.required.no'),
    conditional: t('manual.api.required.conditional'),
  };
  return (
    <table className={`${styles['manual-table']} ${styles['manual-api-table']}`}>
      <thead>
        <tr>
          <th>{t('manual.api.table.parameter')}</th>
          <th>{t('manual.api.table.required')}</th>
          <th>{t('manual.api.table.type')}</th>
          <th>{t('manual.api.table.options')}</th>
        </tr>
      </thead>
      <tbody>
        {fields.map((field) => (
          <tr key={field.name}>
            <td><code>{field.name}</code></td>
            <td>{requiredLabels[field.required]}</td>
            <td><code>{field.type}</code></td>
            <td>{t(field.noteKey)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ApiTabs({ active, t }: { active: ApiProtocol; t: (key: string) => string }) {
  return (
    <nav className={styles['manual-api-tabs']} aria-label={t('manual.api.tablist')}>
      {API_TABS.map((tab) => (
        <NavLink
          key={tab.id}
          className={({ isActive }) => isActive ? `${styles['manual-api-tab']} ${styles['is-active']}` : styles['manual-api-tab']}
          to={tab.path}
          role="tab"
          aria-selected={active === tab.id}
        >
          {t(tab.labelKey)}
        </NavLink>
      ))}
    </nav>
  );
}

export function ApiPage() {
  const t = useT();
  const { protocol } = useParams<{ protocol: string }>();
  const active = API_TABS.find((tab) => tab.id === protocol)?.id;
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const llmBaseUrl = `${origin}/api/v1`;
  const imageBaseUrl = `${origin}/api/image`;

  if (!active) return <Navigate to="/manual/api/chat" replace />;

  const activeTab = API_TABS.find((tab) => tab.id === active) as ApiTab;
  const curlModels =
`curl ${llmBaseUrl}/models \\
  -H "Authorization: Bearer CPX_KEY"`;
  const curlMessages =
`curl ${llmBaseUrl}/messages \\
  -H "x-api-key: CPX_KEY" \\
  -H "anthropic-version: 2023-06-01" \\
  -H "content-type: application/json" \\
  -d '{"model":"MODEL_ID_FROM_MODELS","max_tokens":256,"messages":[{"role":"user","content":"hi"}]}'`;
  const curlExtra =
`curl ${imageBaseUrl}/config \\
  -H "Authorization: Bearer CPX_KEY"`;
  const curlChat =
`curl ${llmBaseUrl}/chat/completions \\
  -H "Authorization: Bearer CPX_KEY" \\
  -H "content-type: application/json" \\
  -d '{"model":"MODEL_ID_FROM_MODELS","messages":[{"role":"user","content":"hi"}]}'`;
  const curlResponses =
`curl ${llmBaseUrl}/responses \\
  -H "Authorization: Bearer CPX_KEY" \\
  -H "content-type: application/json" \\
  -d '{"model":"MODEL_ID_FROM_MODELS","input":"hi"}'`;
  const curlImage =
`curl ${imageBaseUrl}/gen \\
  -H "Authorization: Bearer CPX_KEY" \\
  -F "model=IMAGE_MODEL_FROM_EXTRA" \\
  -F "prompt=A plain black square on white." \\
  -F "n=1" -F "size=1024x1024" -F "quality=low" -F "output_format=png"`;
  const curlEdit =
`curl ${imageBaseUrl}/gen \\
  -H "Authorization: Bearer CPX_KEY" \\
  -F "image=@input.png" \\
  -F "prompt=Remove the background and keep the subject unchanged." \\
  -F "model=IMAGE_MODEL_FROM_EXTRA" \\
  -F "n=1" \\
  -F "size=1024x1024" \\
  -F "output_format=png"`;

  return (
    <PageBody isDocument={true} className={`${styles['manual-page']} api-manual-page`}>
      <p className={styles['manual-intro']}>{t('manual.api.section.intro')}</p>
      <p className={styles['manual-api-base']}>{t('manual.api.baseUrl', { origin })}</p>
      <ApiTabs active={active} t={t} />

      <section>
        <h3>
          {t(activeTab.labelKey)}{' '}
          <a className={styles['manual-inline-link']} href={activeTab.officialUrl} target="_blank" rel="noreferrer">
            {t('manual.surfaces.official')}
          </a>
        </h3>

        {active === CHAT_PROTOCOL && (
          <>
            <p>{t('manual.api.discovery.models')}</p>
            <CopyBlock code={curlModels} />
            <h4>
              {t('manual.api.messages.title')}{' '}
              <a className={styles['manual-inline-link']} href={ANTHROPIC_MESSAGES_URL} target="_blank" rel="noreferrer">
                {t('manual.surfaces.official')}
              </a>
            </h4>
            <p>{t('manual.api.messages.intro')}</p>
            <CopyBlock code={curlMessages} />
            <ApiFieldTable fields={MESSAGES_FIELDS} t={t} />
            <p>{t('manual.api.messages.messageIntro')}</p>
            <ApiFieldTable fields={ANTHROPIC_MESSAGE_FIELDS} t={t} />
            <h4>
              {t('manual.api.chat.title')}{' '}
              <a className={styles['manual-inline-link']} href={API_TABS[0].officialUrl} target="_blank" rel="noreferrer">
                {t('manual.surfaces.official')}
              </a>
            </h4>
            <p>{t('manual.api.chat.intro')}</p>
            <CopyBlock code={curlChat} />
            <ApiFieldTable fields={CHAT_FIELDS} t={t} />
            <p>{t('manual.api.chat.messageIntro')}</p>
            <ApiFieldTable fields={MESSAGE_FIELDS} t={t} />
          </>
        )}

        {active === RESPONSES_PROTOCOL && (
          <>
            <p>{t('manual.api.discovery.models')}</p>
            <CopyBlock code={curlModels} />
            <p>{t('manual.api.responses.intro')}</p>
            <CopyBlock code={curlResponses} />
            <ApiFieldTable fields={RESPONSES_FIELDS} t={t} />
          </>
        )}

        {active === IMAGES_PROTOCOL && (
          <>
            <p>{t('manual.api.discovery.extra')}</p>
            <CopyBlock code={curlExtra} />
            <p>{t('manual.api.images.intro')}</p>
            <CopyBlock code={curlImage} />
            <ApiFieldTable fields={IMAGE_GENERATION_FIELDS} t={t} />
            <h4>{t('manual.api.edits.title')}</h4>
            <p>{t('manual.api.edits.intro')}</p>
            <CopyBlock code={curlEdit} />
            <ApiFieldTable fields={IMAGE_EDIT_FIELDS} t={t} />
          </>
        )}

        <p>{t('manual.api.providerAuthority')}</p>
      </section>
    </PageBody>
  );
}
