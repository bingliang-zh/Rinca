import { useRefreshTask, useVisiblePolling } from '../useRefreshTask';
import adminUI from '../adminUI.module.css';
import { useUnsavedChanges } from '../unsavedChanges';
import { readFailed, readSucceeded, type ReadState } from '../components/common/ReadIndicator';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  PageBody,
  Button,
  Modal,
  SquareTabs,
  ComfyUIModelStore,
  formatLocalDateTime24,
  isComfyUIModelDownloadActive,
  type ComfyUIModelStoreLabels,
} from '@hub/shared';
import {
  api,
  type ComfyUIAdminJob,
  type ComfyUIAdminJobDetail,
  type ComfyUIAdminJobsResponse,
  type ComfyUIAdminStatus,
  type ComfyUIModel,
  type ComfyUIModelDownload,
} from '../api';
import { useApiKeyNameVisibility } from '../apiKeyNameVisibility';
import styles from './ComfyUIOperations.module.css';

const JOB_PAGE_SIZE = 25;

function fmtTime(value: number | null | undefined): string {
  return value ? formatLocalDateTime24(value) : '—';
}

const jobStatusStyles: Record<string, string> = {
  completed: styles.statusCompleted, failed: styles.statusFailed, timed_out: styles.statusTimedOut,
  running: styles.statusRunning, submitting: styles.statusSubmitting, queued: styles.statusQueued,
  cancelling: styles.statusCancelling, cancelled: styles.statusCancelled,
};

function JobTable({
  jobs,
  onCancel,
  onDetail,
  busy,
  displayName,
}: {
  jobs: ComfyUIAdminJob[];
  onCancel: (job: ComfyUIAdminJob) => void;
  onDetail: (job: ComfyUIAdminJob) => void;
  busy: boolean;
  displayName: (name: string) => string;
}) {
  return (
    <table className="comfyui-jobs-table">
      <thead><tr><th>Status</th><th>Owner</th><th>Source</th><th>Created</th><th>Prompt</th><th>Action</th></tr></thead>
      <tbody>
        {jobs.map((job) => (
          <tr key={job.jobId}>
            <td><span className={`${styles.state} ${jobStatusStyles[job.status] ?? ''}`}>{job.status}</span></td>
            <td>{displayName(job.apiKeyName)}<br /><code>{job.apiKeyId.slice(0, 12)}</code></td>
            <td>{job.source}</td>
            <td>{fmtTime(job.createdAt)}</td>
            <td><code>{job.promptId?.slice(0, 14) ?? 'Hub pending'}</code></td>
            <td><div className={styles.jobActions}><Button variant="outline" size="sm" onClick={() => onDetail(job)}>Detail</Button>{['queued', 'running', 'submitting'].includes(job.status) ? <Button disabled={busy} variant="danger" size="sm" onClick={() => onCancel(job)}>Cancel</Button> : null}</div></td>
          </tr>
        ))}
        {jobs.length === 0 && <tr><td colSpan={6} className={adminUI.emptyCell}>No ComfyUI jobs.</td></tr>}
      </tbody>
    </table>
  );
}

const modelStoreLabels: ComfyUIModelStoreLabels = {
  title: 'Shared model store',
  description: 'Model files are shared by every ComfyUI session. Downloads and cancellations affect the shared runtime.',
  refresh: 'Refresh',
  loading: 'Loading…',
  category: 'Category',
  filename: 'Filename',
  url: 'HTTPS download URL',
  categoryPlaceholder: 'checkpoints',
  filenamePlaceholder: 'sdxl/model.safetensors',
  urlPlaceholder: 'https://huggingface.co/…',
  download: 'Download model',
  downloading: 'Downloading…',
  cancel: 'Cancel',
  cancelling: 'Cancelling…',
  delete: 'Delete',
  empty: 'No managed model files.',
  status: {
    queued: 'Queued',
    running: 'Downloading',
    cancelling: 'Cancelling',
    completed: 'Download complete',
    failed: 'Download failed',
    cancelled: 'Cancelled',
  },
  unknownTotal: (downloaded) => `${downloaded} downloaded`,
  bytes: (downloaded, total) => `${downloaded} / ${total}`,
  percent: (value) => `${value}%`,
};

export function ComfyUIOperations() {
  const { displayName } = useApiKeyNameVisibility();
  const [tab, setTab] = useState('overview');
  const [selectedJob, setSelectedJob] = useState<ComfyUIAdminJob | null>(null);
  const [detail, setDetail] = useState<ComfyUIAdminJobDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const detailRequest = useRef(0);
  const [status, setStatus] = useState<ComfyUIAdminStatus | null>(null);
  const [jobs, setJobs] = useState<ComfyUIAdminJobsResponse>({ jobs: [], total: 0, limit: JOB_PAGE_SIZE, offset: 0, hasMore: false });
  const [models, setModels] = useState<ComfyUIModel[]>([]);
  const [downloads, setDownloads] = useState<ComfyUIModelDownload[]>([]);
  const [page, setPage] = useState(0);
  useEffect(() => {
    setJobs((current) => current.offset === page * JOB_PAGE_SIZE
      ? current
      : { jobs: [], total: current.total, limit: JOB_PAGE_SIZE, offset: page * JOB_PAGE_SIZE, hasMore: current.hasMore });
  }, [page]);
  const [modelCategory, setModelCategory] = useState('checkpoints');
  const [modelFilename, setModelFilename] = useState('');
  const [modelUrl, setModelUrl] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [cancellingDownloadId, setCancellingDownloadId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modelStoreReadFailed, setModelStoreReadFailed] = useState(false);
  const hasActiveDownload = downloads.some((download) => isComfyUIModelDownloadActive(download.status));

  const [jobsReadState, setJobsReadState] = useState<ReadState>({});
  useUnsavedChanges(!!modelFilename || !!modelUrl);
  // The queue and service state is the only thing that moves on its own, so the
  // 5 s cycle reads just those two. The model store lives on the ComfyUI host
  // and changes through this page or another client, so it follows the
  // Model store tab instead: entry, manual refresh, a store mutation, and
  // progress while a download is active.
  const refreshQueue = useRefreshTask(`comfyui:${page}`, async isCurrent => {
    const [statusResult, jobsResult] = await Promise.allSettled([
      api.comfyuiStatus(),
      api.comfyuiJobs(JOB_PAGE_SIZE, page * JOB_PAGE_SIZE),
    ]);
    if (!isCurrent()) return;
    setJobsReadState(previous => jobsResult.status === 'fulfilled' ? readSucceeded() : readFailed(previous, jobsResult.reason));
    if (statusResult.status === 'fulfilled') setStatus(statusResult.value);
    if (jobsResult.status === 'fulfilled') setJobs(jobsResult.value);
  });

  const refreshModelStore = useRefreshTask('comfyui:models', async isCurrent => {
    const [modelsResult, downloadsResult] = await Promise.allSettled([
      api.comfyuiModels(),
      api.comfyuiModelDownloads(),
    ]);
    if (!isCurrent()) return;
    if (modelsResult.status === 'fulfilled') {
      setModels(Array.isArray(modelsResult.value.models) ? modelsResult.value.models : []);
    }
    if (downloadsResult.status === 'fulfilled') {
      setDownloads(Array.isArray(downloadsResult.value.downloads) ? downloadsResult.value.downloads : []);
    }
    setModelStoreReadFailed(modelsResult.status === 'rejected' || downloadsResult.status === 'rejected');
  });

  const refreshCurrent = useCallback(async () => {
    await Promise.all([refreshQueue(), refreshModelStore()]);
  }, [refreshModelStore, refreshQueue]);

  useEffect(() => {
    if (tab === 'models') void refreshModelStore();
  }, [refreshModelStore, tab]);
  useVisiblePolling(refreshQueue, 5_000, true, String(page));
  // A download reports progress only while something is actually downloading.
  useVisiblePolling(refreshModelStore, 5_000, hasActiveDownload);

  const closeDetail = useCallback(() => {
    detailRequest.current += 1;
    setSelectedJob(null);
    setDetail(null);
    setDetailError(null);
  }, []);

  async function openDetail(job: ComfyUIAdminJob) {
    const request = ++detailRequest.current;
    setSelectedJob(job);
    setDetail(null);
    setDetailError(null);
    try {
      const result = await api.comfyuiJobDetail(job.jobId);
      if (request === detailRequest.current) setDetail(result);
    } catch (failure) {
      if (request === detailRequest.current) setDetailError(failure instanceof Error ? failure.message : String(failure));
    }
  }

  useEffect(() => () => { detailRequest.current += 1; }, []);

  async function cancelJob(job: ComfyUIAdminJob) {
    if (!window.confirm(`Cancel ComfyUI job ${job.jobId}?`)) return;
    setBusy(`job:${job.jobId}`);
    try {
      await api.comfyuiQueueAction({ action: 'cancel', jobId: job.jobId });
      await refreshCurrent();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(null);
    }
  }

  async function downloadModel(input: { category: string; filename: string; url: string }) {
    const { category, filename, url } = input;
    if (!category || !filename || !/^https:\/\//i.test(url)) {
      setError('Enter a category, filename, and approved HTTPS URL.');
      return;
    }
    setBusy('model-download');
    try {
      await api.comfyuiModelDownload({ category, filename, url });
      setModelFilename('');
      setModelUrl('');
      await refreshCurrent();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(null);
    }
  }

  async function cancelDownload(download: ComfyUIModelDownload) {
    if (!window.confirm(`Cancel model download ${download.category}/${download.filename}?`)) return;
    setCancellingDownloadId(download.jobId);
    try {
      await api.comfyuiModelDownloadCancel(download.jobId);
      await refreshCurrent();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setCancellingDownloadId(null);
    }
  }

  async function deleteModel(model: ComfyUIModel) {
    if (!window.confirm(`Delete ${model.category}/${model.filename}? This is a shared model file.`)) return;
    setBusy(`delete:${model.category}/${model.filename}`);
    try {
      await api.comfyuiModelDelete({ category: model.category, filename: model.filename });
      await refreshCurrent();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(null);
    }
  }

  const service = status?.service;
  const serviceLabel = !status ? 'Unknown' : !service?.available
    ? 'Unavailable'
    : service.maintenance
      ? 'Maintenance'
      : service.native?.healthy === false
        ? 'Engine unreachable'
        : 'Online';
  const serviceUnavailable = !service?.available || service.native?.healthy === false;

  return (
    <>
      <SquareTabs idPrefix="comfyui-operations" ariaLabel="ComfyUI operations sections"
        tabs={[{ value: 'overview', label: 'Overview' }, { value: 'models', label: 'Model store' }]}
        value={tab} onChange={setTab} />
    <PageBody isDocument={false}>
      <div role="tabpanel" aria-labelledby={`comfyui-operations-tab-${tab}`} className={styles.panel}>

      {error && <div className={`error-box ${adminUI.errorBox}`}>{error}</div>}
      <div className={`${adminUI.sectionHeaderBase} ${adminUI.sectionHeader}`}>
        <div>
          <h2>ComfyUI admin</h2>
          <p className={adminUI.sectionCaption}>Manage the shared queue and model store here; open the native ComfyUI UI from the user workspace.</p>
        </div>
        <div className={adminUI.sectionActions}>
          <Button variant="outline" size="sm" onClick={() => void refreshCurrent()}>Refresh</Button>
        </div>
      </div>

      {tab === 'overview' && <>
      <div className={styles.statusStrip} aria-label="ComfyUI status">
        <div className={styles.statusItem}>
          <span>Service</span>
          <strong>{serviceLabel}</strong>
          <small>
            {service?.version
              ? `Agent ${service.version}`
              : serviceUnavailable
                ? 'ComfyUI host or operations agent is unreachable.'
                : 'No service status'}
            {' · '}{fmtTime(service?.sampledAt)}
          </small>
        </div>
        <div className={styles.statusItem}>
          <span>Hub queue</span>
          <strong>{status?.queue.running.length ?? 0} running · {status?.queue.pending.length ?? 0} pending</strong>
          <small>{service?.maintenance ? 'Maintenance is active.' : 'Durable Hub jobs, including jobs awaiting submission.'}</small>
        </div>
        <div className={styles.statusItem}>
          <span>Recent outcomes</span>
          <strong>{status?.jobs.last24h.completed ?? 0} success · {status?.jobs.last24h.failed ?? 0} failed / 24h</strong>
          <small>{status?.jobs.last7d.completed ?? 0} success · {status?.jobs.last7d.failed ?? 0} failed · {status?.jobs.last7d.timedOut ?? 0} timed out / 7d</small>
        </div>
      </div>


      <section className={styles.jobsSection}>
      <div className={`${adminUI.sectionHeaderBase} ${adminUI.sectionHeader}`}><div><h2>Current and recent jobs</h2><p className={adminUI.sectionCaption}>Admin sees all owners. Page {page + 1} of {Math.max(1, Math.ceil(jobs.total / JOB_PAGE_SIZE))}.</p></div></div>
      <div className={styles.tableWrap}>{!jobsReadState.checkedAt && jobsReadState.error ? <span className={adminUI.emptyCell}>Unavailable</span> : <JobTable jobs={jobs.jobs} onCancel={(job) => void cancelJob(job)} onDetail={(job) => void openDetail(job)} busy={!!busy} displayName={displayName} />}</div>
      <div className={styles.pagination}>
        <Button variant="outline" size="sm" disabled={page === 0 || !!busy} onClick={() => setPage((current) => Math.max(0, current - 1))}>Previous</Button>
        <span>{jobs.total.toLocaleString()} total jobs</span>
        <Button variant="outline" size="sm" disabled={!jobs.hasMore || !!busy} onClick={() => setPage((current) => current + 1)}>Next</Button>
      </div>

      </section>
      </>}
      {tab === 'models' && <><ComfyUIModelStore
        labels={modelStoreLabels}
        models={models}
        downloads={downloads}
        inventoryUnavailable={modelStoreReadFailed}
        error={modelStoreReadFailed
          ? serviceUnavailable
            ? 'Model store unavailable while the ComfyUI host is offline.'
            : 'Could not load the shared model store. Use Refresh to try again.'
          : undefined}
        modelCategory={modelCategory}
        modelFilename={modelFilename}
        modelUrl={modelUrl}
        downloadBusy={busy === 'model-download'}
        deleteBusy={busy?.startsWith('delete:') === true}
        cancellingJobId={cancellingDownloadId}
        onModelCategoryChange={setModelCategory}
        onModelFilenameChange={setModelFilename}
        onModelUrlChange={setModelUrl}
        onDownload={downloadModel}
        onCancelDownload={cancelDownload}
        onDeleteModel={deleteModel}
        canCancelDownload={() => true}
      /></>}
      </div>
    </PageBody>
    <Modal open={selectedJob !== null} onClose={closeDetail} title="ComfyUI job detail"
      actions={<Button variant="outline" onClick={closeDetail}>Close</Button>}>
      <div className={styles.jobDetail} data-comfyui-job-detail>
        {!detail && !detailError && <p role="status">Loading job detail…</p>}
        {detailError && <p className={`error-box ${adminUI.errorBox}`} role="alert">{detailError}</p>}
        {detail && <>
          <dl className={styles.detailMetadata}>
            <dt>Job ID</dt><dd><code>{detail.jobId}</code></dd>
            <dt>Prompt ID</dt><dd><code>{detail.promptId ?? 'Hub pending'}</code></dd>
            <dt>Owner</dt><dd>{displayName(detail.apiKeyName)} · <code>{detail.apiKeyId}</code></dd>
            <dt>Status / source</dt><dd>{detail.status} / {detail.source}</dd>
            {(['createdAt', 'updatedAt', 'submittedAt', 'startedAt', 'completedAt', 'lastCheckedAt'] as const).map((key) =>
              <div className={styles.detailTime} key={key}><dt>{key.replace('At', '').replace('lastChecked', 'Last checked')}</dt><dd>{fmtTime(detail[key])}</dd></div>)}
          </dl>
          {detail.error && <p className={`error-box ${adminUI.errorBox}`}>{detail.error}</p>}
          <h4>Workflow parameters</h4>
          {detail.payloadState === 'unavailable' ? <p>Recorded workflow parameters are unavailable for this job.</p> :
            Object.entries(detail.workflow ?? {}).map(([id, node]) => {
              const record = node && typeof node === 'object' && !Array.isArray(node) ? node as Record<string, unknown> : {};
              return <details key={id} open><summary>Node {id} · {String(record.class_type ?? 'Unknown type')}</summary>
                <pre>{JSON.stringify(record.inputs ?? node, null, 2)}</pre></details>;
            })}
          <h4>Outputs</h4>
          {detail.outputs.length ? <pre>{JSON.stringify(detail.outputs, null, 2)}</pre> : <p>No recorded outputs.</p>}
          <details><summary>Sanitized JSON</summary><pre>{JSON.stringify({ ...detail, apiKeyName: displayName(detail.apiKeyName) }, null, 2)}</pre></details>
        </>}
      </div>
    </Modal>
    </>
  );
}
