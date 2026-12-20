import { useEffect, useState } from 'react';
import {
  PageBody,
  ComfyUIModelStore,
  ComfyUIModelStoreUnavailable,
  isComfyUIModelDownloadActive,
  type ComfyUIModelDownloadInput,
  type ComfyUIModelStoreLabels,
  Button,
} from '@hub/shared';
import {
  createComfyUINativeSession,
  cancelComfyUIModelDownload,
  deleteComfyUIModel,
  downloadComfyUIModel,
  listComfyUIModels,
  listComfyUIModelDownloads,
  type ComfyUIModel,
  type ComfyUIModelDownload,
} from './api';
import { useConfig } from './config';
import { useT } from './i18n/i18n';
import styles from './ComfyUIPage.module.css';

interface ComfyUITab {
  readonly closed: boolean;
  opener: unknown;
  close(): void;
  location: { replace(path: string): void };
}

interface ComfyUIBrowser {
  open(url: string, target: string): ComfyUITab | null;
}

/**
 * Open the authenticated native workspace in a new tab.
 *
 * The blank tab is created synchronously from the click event so browsers do
 * not block it as a popup. The session request happens afterwards and only
 * the new tab is navigated.
 */
export async function openComfyUITab(
  createSession: () => Promise<string>,
  browser: ComfyUIBrowser = window,
): Promise<void> {
  const tab = browser.open('about:blank', '_blank');
  if (!tab) throw new Error('Allow pop-ups to open ComfyUI in a new tab.');
  tab.opener = null;

  try {
    const path = await createSession();
    if (tab.closed) throw new Error('The ComfyUI tab was closed before it could open.');
    tab.location.replace(path);
  } catch (reason) {
    if (!tab.closed) tab.close();
    throw reason;
  }
}


/** Standard "leaves the hub" glyph; follows the CTA label color. */
function ExternalLinkIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M7 17 17 7" />
      <path d="M8 7h9v9" />
    </svg>
  );
}

export function ComfyUIPage({ token }: { token: string }) {
  const t = useT();
  const cfg = useConfig(token);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [models, setModels] = useState<ComfyUIModel[]>([]);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [modelStoreReadFailed, setModelStoreReadFailed] = useState(false);
  const [modelCategory, setModelCategory] = useState('checkpoints');
  const [modelFilename, setModelFilename] = useState('');
  const [modelUrl, setModelUrl] = useState('');
  const [modelBusy, setModelBusy] = useState(false);
  const [modelDownloads, setModelDownloads] = useState<ComfyUIModelDownload[]>([]);
  const [cancellingJobId, setCancellingJobId] = useState<string | null>(null);
  const modelsManage = cfg?.comfyui?.capabilities?.modelsManage === true;

  const [modelsRefreshing, setModelsRefreshing] = useState(false);
  const modelStoreLabels: ComfyUIModelStoreLabels = {
    title: t('comfyui.models.title'),
    description: t('comfyui.models.description'),
    refresh: t('comfyui.models.refresh'),
    loading: t('common.loading'),
    category: t('comfyui.models.category'),
    filename: t('comfyui.models.filename'),
    url: t('comfyui.models.url'),
    categoryPlaceholder: 'checkpoints',
    filenamePlaceholder: 'sdxl/model.safetensors',
    urlPlaceholder: 'https://huggingface.co/…',
    download: t('comfyui.models.download'),
    downloading: t('comfyui.models.downloading'),
    cancel: t('common.cancel'),
    cancelling: t('comfyui.models.cancelling'),
    delete: t('common.delete'),
    empty: t('comfyui.models.empty'),
    status: {
      queued: t('comfyui.models.progress.queued'),
      running: t('comfyui.models.progress.running'),
      cancelling: t('comfyui.models.progress.cancelling'),
      completed: t('comfyui.models.progress.completed'),
      failed: t('comfyui.models.progress.failed'),
      cancelled: t('comfyui.models.progress.cancelled'),
    },
    unknownTotal: (downloaded) => t('comfyui.models.progress.unknownTotal', { downloaded }),
    bytes: (downloaded, total) => t('comfyui.models.progress.bytes', { downloaded, total }),
    percent: (value) => t('comfyui.models.progress.percent', { percent: value }),
  };

  // The model store is loaded once on open and on explicit user refresh only:
  // no polling, so a transient 502 can never interrupt the page at all.
  async function refreshModelStore() {
    if (!modelsManage) return;
    setModelsRefreshing(true);
    try {
      const [listed, downloads] = await Promise.all([
        listComfyUIModels(token),
        listComfyUIModelDownloads(token),
      ]);
      setModels(listed);
      setModelDownloads(downloads.filter((download) => download.status !== 'completed'));
      setModelsError(null);
      setModelStoreReadFailed(false);
    } catch (reason) {
      setModelsError(reason instanceof Error ? reason.message : String(reason));
      setModelStoreReadFailed(true);
    } finally {
      setModelsRefreshing(false);
    }
  }

  useEffect(() => {
    void refreshModelStore();
  }, [token, modelsManage]);

  async function downloadModel(input: ComfyUIModelDownloadInput) {
    const { category, filename, url } = input;
    if (!category || !filename || !/^https:\/\//i.test(url)) {
      setModelsError(t('comfyui.models.invalidUrl'));
      return;
    }
    setModelBusy(true);
    setModelsError(null);
    try {
      await downloadComfyUIModel(token, { category, filename, url });
      setModelFilename('');
      setModelUrl('');
      void refreshModelStore();
    } catch (reason) {
      setModelsError(reason instanceof Error ? reason.message : t('comfyui.models.downloadFailed'));
    } finally {
      setModelBusy(false);
    }
  }

  async function removeModel(model: ComfyUIModel) {
    if (!window.confirm(t('comfyui.models.deleteConfirm', { filename: `${model.category}/${model.filename}` }))) return;
    setModelBusy(true);
    setModelsError(null);
    try {
      await deleteComfyUIModel(token, { category: model.category, filename: model.filename });
      await refreshModelStore();
    } catch (reason) {
      setModelsError(reason instanceof Error ? reason.message : t('comfyui.models.deleteFailed'));
    } finally {
      setModelBusy(false);
    }
  }

  async function cancelModelDownload(download: ComfyUIModelDownload) {
    if (!download.canCancel || !isComfyUIModelDownloadActive(download.status)) return;
    setCancellingJobId(download.jobId);
    setModelsError(null);
    try {
      const cancelled = await cancelComfyUIModelDownload(token, download.jobId);
      setModelDownloads((current) => current.map((item) => (
        item.jobId === cancelled.jobId ? { ...item, ...cancelled } : item
      )));
    } catch (reason) {
      setModelsError(reason instanceof Error ? reason.message : t('comfyui.models.cancelFailed'));
    } finally {
      setCancellingJobId(null);
    }
  }

  async function openNativeComfyUI() {
    setOpening(true);
    setError(null);
    try {
      await openComfyUITab(
        () => createComfyUINativeSession(token, cfg?.comfyui?.nativeSessionPath),
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setOpening(false);
    }
  }

  const modelGuide = (
    <details className={styles['comfyui-guide']} aria-labelledby="comfyui-guide-title">
      <summary className={styles['comfyui-guide-summary']}>
        <span className="eyebrow">{t('comfyui.help.eyebrow')}</span>
        <span className="comfyui-guide-title" id="comfyui-guide-title">{t('comfyui.help.title')}</span>
      </summary>
      <p className={styles['comfyui-guide-intro']}>{t('comfyui.help.intro')}</p>
      <div className="comfyui-guide-grid">
        <article className={styles['comfyui-help-card']}>
          <h3>{t('comfyui.help.server.title')}</h3>
          <ol>
            <li>{t('comfyui.help.server.step1')}</li>
            <li>{t('comfyui.help.server.step2')}</li>
            <li>{t('comfyui.help.server.step3')}</li>
            <li>{t('comfyui.help.server.step4')}</li>
          </ol>
          <div className={styles['comfyui-help-example']}>
            <h4>{t('comfyui.help.example.title')}</h4>
            <p>{t('comfyui.help.example.intro')}</p>
            <dl>
              <div>
                <dt>{t('comfyui.help.example.category')}</dt>
                <dd><code>checkpoints</code></dd>
              </div>
              <div>
                <dt>{t('comfyui.models.filename')}</dt>
                <dd><code>{t('comfyui.help.example.filename')}</code></dd>
              </div>
              <div>
                <dt>{t('comfyui.help.example.urlLabel')}</dt>
                <dd><code>{t('comfyui.help.example.url')}</code></dd>
              </div>
            </dl>
            <p>{t('comfyui.help.example.result')}</p>
          </div>
        </article>
        <article className={styles['comfyui-help-card']}>
          <h3>{t('comfyui.help.native.title')}</h3>
          <p>{t('comfyui.help.native.body')}</p>
          <p className={styles['comfyui-help-tip']}>{t('comfyui.help.native.tip')}</p>
          <h3>{t('comfyui.help.delete.title')}</h3>
          <p>{t('comfyui.help.delete.body')}</p>
        </article>
      </div>
      <p className={styles['comfyui-help-permission']}>{t('comfyui.help.permission')}</p>
    </details>
  );

  if (!cfg) return <PageBody isDocument={false}><p>{t('common.loading')}</p></PageBody>;
  if (!cfg.comfyui?.enabled) {
    return <PageBody isDocument={false}><p>{t('comfyui.disabled')}</p></PageBody>;
  }

  return (
    <PageBody isDocument={false}>
      <section className={styles['comfyui-hero']} aria-labelledby="comfyui-hero-title">
        <div className={styles['comfyui-hero-copy']}>
          <span className="eyebrow">{t('comfyui.native.eyebrow')}</span>
          <h2 id="comfyui-hero-title">{t('comfyui.native.title')}</h2>
          <p>{t('comfyui.native.description')}</p>
          <small>{t('comfyui.native.isolation')}</small>
        </div>
        <Button
          type="button"
          variant="primary"
          className={styles['comfyui-hero-cta']}
          onClick={openNativeComfyUI}
          disabled={opening}
          aria-label={t('comfyui.native.open')}
        >
          {opening ? t('comfyui.native.connecting') : t('comfyui.native.open')}
          <ExternalLinkIcon />
        </Button>
      </section>

      {error && <div className={styles['error-banner']}>{error}</div>}

      {modelsManage ? (
        <ComfyUIModelStore
          labels={modelStoreLabels}
          models={models}
          downloads={modelDownloads}
          inventoryUnavailable={modelStoreReadFailed}
          modelCategory={modelCategory}
          modelFilename={modelFilename}
          modelUrl={modelUrl}
          refreshing={modelsRefreshing}
          downloadBusy={modelBusy}
          deleteBusy={modelBusy}
          cancellingJobId={cancellingJobId}
          showRefresh
          guide={modelGuide}
          error={modelsError}
          onRefresh={() => void refreshModelStore()}
          onModelCategoryChange={setModelCategory}
          onModelFilenameChange={setModelFilename}
          onModelUrlChange={setModelUrl}
          onDownload={downloadModel}
          onCancelDownload={cancelModelDownload}
          onDeleteModel={removeModel}
        />
      ) : (
        <ComfyUIModelStoreUnavailable>{t('comfyui.models.unavailable')}</ComfyUIModelStoreUnavailable>
      )}

    </PageBody>
  );
}
