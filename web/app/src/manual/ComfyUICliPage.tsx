import styles from '../manual.module.css';
import {
  PageBody,
} from '@hub/shared';
import { useT } from '../i18n/i18n';

type Param = readonly [string, string, boolean];
type Api = { method: string; path: string; note: string; params?: Param[]; response: string };
const ids: Param[] = [['ids', 'string[] (task IDs)', true]];
const envelope: Param[] = [['version', '1', true], ['request_id', 'string', true], ['type', 'operation name', true], ['data', 'object', true]];
const transfer: Param[] = [['transfer_id', 'string', true]];
const model: Param[] = [['category', 'string', true], ['filename', 'string (relative path)', true]];
const job: Param[] = [['jobId (path)', 'string', true]];
const native: Api[] = [
  { method: 'POST', path: '/api/comfyui/native/session', note: 'session', response: 'Set-Cookie; path' },
  { method: 'POST', path: '/comfyui/prompt', note: 'prompt', params: [['prompt', 'object (API graph)', true], ['client_id', 'string', false], ['extra_data', 'object', false], ['outputs_to_execute', 'string[]', false]], response: 'prompt_id' },
  { method: 'GET / POST', path: '/comfyui/queue', note: 'queue', params: [['delete (POST)', 'string[] (prompt IDs)', true]], response: 'GET: queue_running, queue_pending; POST: {}' },
  { method: 'POST', path: '/comfyui/interrupt', note: 'interrupt', response: '{}' },
  { method: 'GET', path: '/comfyui/history', note: 'history', response: '{ [prompt_id]: { outputs, status, … } }' },
  { method: 'GET', path: '/comfyui/history/:promptId', note: 'history', params: [['promptId (path)', 'string', true]], response: '{ [prompt_id]: { outputs, status, … } }' },
  { method: 'GET', path: '/comfyui/view', note: 'view', params: [['filename (query)', 'string', true], ['subfolder (query)', 'string', false], ['type (query)', 'input | output | temp', false]], response: 'HTTP file bytes' },
  { method: 'POST', path: '/comfyui/upload/image', note: 'image', params: [['image (multipart)', 'file', true], ['subfolder', 'string', false], ['type', 'input | output | temp', false], ['overwrite', 'boolean string', false]], response: 'name, subfolder, type' },
  { method: 'GET', path: '/comfyui/system_stats', note: 'metadata', response: 'system, devices' },
  { method: 'GET', path: '/comfyui/object_info', note: 'metadata', response: '{ [nodeClass]: { input, output, … } }' },
  { method: 'GET', path: '/comfyui/object_info/:nodeClass', note: 'metadata', params: [['nodeClass (path)', 'string', true]], response: '{ [nodeClass]: { input, output, … } }' },
  { method: 'WS', path: '/comfyui/ws', note: 'nativews', params: [['clientId (query)', 'string', false]], response: 'type, data (status / progress / execution events)' },
];
const operations: Api[] = [
  { method: 'WS', path: 'tasks.submit', note: 'submit', params: [['tasks', 'object[]', true], ['tasks[].submission_id', 'string', true], ['tasks[].prompt', 'object (API graph)', true], ['tasks[].client_ref', 'string', false], ['tasks[].input_files', 'string[] (file IDs)', false], ['tasks[].extra_data', 'object', false], ['tasks[].outputs_to_execute', 'string[]', false]], response: 'data.results[]: client_ref?, task_id, status | error' },
  { method: 'WS', path: 'tasks.get', note: 'ids', params: ids, response: 'data.results[]: task snapshot | { task_id, error }' },
  { method: 'WS', path: 'tasks.cancel', note: 'ids', params: ids, response: 'data.results[]: task_id, cancelled | error' },
  { method: 'WS', path: 'tasks.subscribe', note: 'ids', params: ids, response: 'data.results[]: task_id, subscribed=true | error' },
  { method: 'WS', path: 'tasks.unsubscribe', note: 'ids', params: ids, response: 'data.results[]: task_id, subscribed=false | error' },
  { method: 'WS', path: 'files.upload.begin', note: 'begin', params: [['filename', 'string', true], ['size', 'integer (bytes)', true], ['sha256', 'string (64 hex characters)', true]], response: 'data: upload_required, transfer_id?, file?, upload_limit_bytes' },
  { method: 'WS', path: 'files.upload.finish', note: 'finish', params: transfer, response: 'data: file_id, input_ref, filename, size, sha256' },
  { method: 'WS', path: 'files.upload.abort', note: 'abort', params: transfer, response: 'data: aborted' },
];
const models: Api[] = [
  { method: 'GET', path: '/api/comfyui/models', note: 'modelread', response: 'Model inventory' },
  { method: 'POST', path: '/api/comfyui/models/download', note: 'modeldownload', params: [...model, ['url', 'string (download URL)', true]], response: 'Download job' },
  { method: 'GET', path: '/api/comfyui/models/downloads', note: 'modelread', response: 'Download jobs' },
  { method: 'GET', path: '/api/comfyui/models/download/:jobId', note: 'modelread', params: job, response: 'Download job status' },
  { method: 'POST', path: '/api/comfyui/models/download/:jobId/cancel', note: 'modelread', params: job, response: 'Cancellation result' },
  { method: 'POST', path: '/api/comfyui/models/delete', note: 'modeldelete', params: model, response: 'Deletion result' },
  { method: 'POST', path: '/api/comfyui/plugins/actions', note: 'plugin', params: [['action', 'install | update | enable | disable | uninstall', true], ['packageId', 'string', true], ['version', 'string', false]], response: 'Plugin action result' },
];

export function ComfyUICliPage() {
  const t = useT();
  const params = (rows: readonly Param[]) => (
    <table className={`${styles['manual-table']} ${styles['manual-api-table']}`}>
      <thead><tr><th>{t('manual.comfyui.ref.field')}</th><th>{t('manual.comfyui.ref.type')}</th><th>{t('manual.comfyui.ref.required')}</th></tr></thead>
      <tbody>{rows.map(([field, type, required]) => <tr key={field}><td><code>{field}</code></td><td><code>{type}</code></td><td>{t(required ? 'manual.comfyui.ref.yes' : 'manual.comfyui.ref.no')}</td></tr>)}</tbody>
    </table>
  );
  const details = (api: Api) => (
    <details className={styles['comfyui-api-detail']} key={api.path}>
      <summary><code>{api.method} {api.path}</code></summary>
      <p>{t('manual.comfyui.ref.' + api.note)}</p>
      <h4>{t('manual.comfyui.ref.params')}</h4>
      {api.params ? params(api.params) : <p>{t('manual.comfyui.ref.none')}</p>}
      <table className={styles['manual-table']}><tbody><tr><th>{t('manual.comfyui.ref.response')}</th><td><code>{api.response}</code></td></tr></tbody></table>
    </details>
  );
  return (
    <PageBody isDocument={true} className={`${styles['manual-page']} ${styles['comfyui-manual']}`}>
      <h3>{t('manual.comfyui.ref.urls')}</h3>
      <p>{t('manual.comfyui.ref.intro')}</p>
      <table className={`${styles['manual-table']} ${styles['manual-api-table']}`}>
        <thead><tr><th>URL</th><th>{t('manual.comfyui.ref.auth')}</th></tr></thead>
        <tbody>
          <tr><td><code>{window.location.origin}/comfyui/*</code></td><td>{t('manual.comfyui.guide.cookie')}</td></tr>
          <tr><td><code>{window.location.origin.replace(/^http/, 'ws')}/api/comfyui/ws</code></td><td><code>Authorization: Bearer API_KEY · comfyui</code></td></tr>
          <tr><td><code>/api/comfyui/models*</code></td><td><code>Bearer · comfyui.models.manage</code></td></tr>
          <tr><td><code>/api/comfyui/plugins/actions</code></td><td><code>Bearer · comfyui.plugins.manage</code></td></tr>
        </tbody>
      </table>
      <section><h3>{t('manual.comfyui.ref.native')}</h3>{native.map(details)}</section>
      <section>
        <h3>{t('manual.comfyui.ref.agent')}</h3><p>{t('manual.comfyui.ref.agentauth')}</p>
        <h4>{t('manual.comfyui.ref.envelope')}</h4>
        {params(envelope)}
        <p>{t('manual.comfyui.ref.correlation')}</p>{operations.map(details)}
        <h4>{t('manual.comfyui.ref.task')}</h4>
        <table className={`${styles['manual-table']} ${styles['manual-api-table']}`}><tbody>
          <tr><th><code>task_id / job_id</code></th><td><code>string</code></td></tr>
          <tr><th><code>status</code></th><td><code>submitting | queued | running | completed | failed | cancelled | timed_out</code></td></tr>
          <tr><th><code>outputs[]</code></th><td><code>filename, subfolder, type, url</code></td></tr>
          <tr><th><code>error</code></th><td><code>string | null</code></td></tr>
        </tbody></table>
        <p>{t('manual.comfyui.ref.snapshot')}</p><h4>{t('manual.comfyui.ref.events')}</h4>
        <table className={`${styles['manual-table']} ${styles['manual-api-table']}`}>
          <thead><tr><th><code>type</code></th><th><code>data</code></th><th>{t('manual.comfyui.ref.usage')}</th></tr></thead>
          <tbody>
            <tr><td><code>tasks.updated</code></td><td>{t('manual.comfyui.ref.task')}</td><td>{t('manual.comfyui.ref.updated')}</td></tr>
            <tr><td><code>tasks.progress</code></td><td><code>task_id, progress (value, max, …)</code></td><td>{t('manual.comfyui.ref.progress')}</td></tr>
          </tbody>
        </table>
      </section>
      <section><h3>{t('manual.comfyui.ref.models')}</h3><p>{t('manual.comfyui.ref.modelread')}</p>{models.map(details)}</section>
      <section><h3>{t('manual.comfyui.ref.rules')}</h3><p>{t('manual.comfyui.ref.limits')}</p><p>{t('manual.comfyui.ref.errors')}</p><p>{t('manual.comfyui.retired')}</p></section>
    </PageBody>
  );
}
