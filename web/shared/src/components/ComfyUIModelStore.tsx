import type { ReactNode } from 'react';
import {
  comfyUIModelDownloadPercent,
  formatComfyUIModelSize,
  isComfyUIModelDownloadActive,
  type ComfyUIModel,
  type ComfyUIModelDownload,
  type ComfyUIModelDownloadInput,
  type ComfyUIModelDownloadStatus,
} from '../comfyui';
import { Button } from './Button';
import { SquareTextField } from './SquareControls';
import styles from './ComfyUIModelStore.module.css';

export interface ComfyUIModelStoreLabels {
  title: ReactNode;
  description: ReactNode;
  refresh: string;
  loading: ReactNode;
  category: ReactNode;
  filename: ReactNode;
  url: ReactNode;
  categoryPlaceholder: string;
  filenamePlaceholder: string;
  urlPlaceholder: string;
  download: ReactNode;
  downloading: ReactNode;
  cancel: ReactNode;
  cancelling: ReactNode;
  delete: ReactNode;
  empty: ReactNode;
  status: Record<ComfyUIModelDownloadStatus, ReactNode>;
  unknownTotal: (downloaded: string) => ReactNode;
  bytes: (downloaded: string, total: string) => ReactNode;
  percent: (value: number) => ReactNode;
}

export interface ComfyUIModelStoreProps {
  labels: ComfyUIModelStoreLabels;
  models: ComfyUIModel[];
  downloads: ComfyUIModelDownload[];
  modelCategory: string;
  modelFilename: string;
  modelUrl: string;
  refreshing?: boolean;
  downloadBusy?: boolean;
  deleteBusy?: boolean;
  cancellingJobId?: string | null;
  showRefresh?: boolean;
  guide?: ReactNode;
  error?: ReactNode;
  inventoryUnavailable?: boolean;
  className?: string;
  onRefresh?: () => void;
  onModelCategoryChange: (value: string) => void;
  onModelFilenameChange: (value: string) => void;
  onModelUrlChange: (value: string) => void;
  onDownload: (input: ComfyUIModelDownloadInput) => void | Promise<void>;
  onCancelDownload?: (download: ComfyUIModelDownload) => void | Promise<void>;
  onDeleteModel?: (model: ComfyUIModel) => void | Promise<void>;
  canCancelDownload?: (download: ComfyUIModelDownload) => boolean;
}

function RefreshIcon({ spinning = false }: { spinning?: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={[styles.refreshIcon, spinning ? styles.spinning : ''].filter(Boolean).join(' ')}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M20 11A8 8 0 0 0 5.1 8" />
      <path d="M4 13a8 8 0 0 0 14.9 3" />
      <path d="M20 4v4h-4" />
      <path d="M4 20v-4h4" />
    </svg>
  );
}

/** Unavailable state uses the same surface and empty treatment as the model store. */
export function ComfyUIModelStoreUnavailable({ children }: { children: ReactNode }) {
  return <section data-comfyui-model-store className={styles.root} aria-live="polite">
    <p className={styles.empty}>{children}</p>
  </section>;
}

export function ComfyUIModelStore({
  labels,
  models,
  downloads,
  modelCategory,
  modelFilename,
  modelUrl,
  refreshing = false,
  downloadBusy = false,
  deleteBusy = false,
  cancellingJobId = null,
  showRefresh = false,
  guide,
  error,
  inventoryUnavailable = false,
  className = '',
  onRefresh,
  onModelCategoryChange,
  onModelFilenameChange,
  onModelUrlChange,
  onDownload,
  onCancelDownload,
  onDeleteModel,
  canCancelDownload = (download) => download.canCancel === true,
}: ComfyUIModelStoreProps) {
  const handleDownload = () => {
    void onDownload({
      category: modelCategory.trim(),
      filename: modelFilename.trim(),
      url: modelUrl.trim(),
    });
  };

  return (
    <section data-comfyui-model-store className={[styles.root, className].filter(Boolean).join(' ')} aria-live="polite">
      <div className={styles.header}>
        <div>
          <h2>{labels.title}</h2>
          <p>{labels.description}</p>
        </div>
        {showRefresh && onRefresh && (
          <Button
            variant="outline"
            type="button"
            size="sm"
            className={styles.refreshButton}
            title={labels.refresh}
            aria-label={labels.refresh}
            onClick={onRefresh}
            disabled={refreshing || downloadBusy || deleteBusy}
          >
            <RefreshIcon spinning={refreshing} />
          </Button>
        )}
      </div>

      {guide}

      <div className={styles.form}>
        <label>
          <span>{labels.category}</span>
          <SquareTextField
            value={modelCategory}
            onChange={(event) => onModelCategoryChange(event.target.value)}
            placeholder={labels.categoryPlaceholder}
          />
        </label>
        <label>
          <span>{labels.filename}</span>
          <SquareTextField
            value={modelFilename}
            onChange={(event) => onModelFilenameChange(event.target.value)}
            placeholder={labels.filenamePlaceholder}
          />
        </label>
        <label className={styles.url}>
          <span>{labels.url}</span>
          <SquareTextField
            value={modelUrl}
            onChange={(event) => onModelUrlChange(event.target.value)}
            placeholder={labels.urlPlaceholder}
            inputProps={{ type: 'url' }}
          />
        </label>
        <Button
          className={styles.submit}
          variant="primary"
          type="button"
          onClick={handleDownload}
          disabled={downloadBusy || inventoryUnavailable}
        >
          {downloadBusy ? labels.downloading : labels.download}
        </Button>
      </div>

      {error && <div className={styles.error}>{error}</div>}

      <div className={styles.downloads}>
        {downloads.map((download) => {
          const percent = comfyUIModelDownloadPercent(download);
          const active = isComfyUIModelDownloadActive(download.status);
          const canCancel = onCancelDownload && canCancelDownload(download);
          return (
            <div className={`${styles.download} ${download.status === 'failed' ? styles.failed : ''}`} key={download.jobId}>
              <div className={styles.downloadHeader}>
                <strong>{download.category}/{download.filename}</strong>
                <span className={styles.status}>
                  {labels.status[download.status] ?? download.status}
                </span>
                {canCancel && active && (
                  <Button
                    variant="outline"
                    type="button"
                    size="sm"
                    onClick={() => void onCancelDownload(download)}
                    disabled={cancellingJobId === download.jobId || download.status === 'cancelling'}
                  >
                    {cancellingJobId === download.jobId ? labels.cancelling : labels.cancel}
                  </Button>
                )}
              </div>
              {active && (
                <div
                  className={`${styles.progress} ${percent === null ? styles.indeterminate : ''}`}
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent ?? undefined}
                >
                  <span style={{ width: `${percent ?? 0}%` }} />
                </div>
              )}
              <div className={styles.downloadMeta}>
                <span>
                  {percent === null
                    ? labels.unknownTotal(formatComfyUIModelSize(download.downloadedBytes))
                    : labels.bytes(
                      formatComfyUIModelSize(download.downloadedBytes),
                      formatComfyUIModelSize(download.totalBytes ?? 0),
                    )}
                </span>
                {percent !== null && <span>{labels.percent(percent)}</span>}
              </div>
              {download.error && <div className={styles.downloadError}>{download.error}</div>}
            </div>
          );
        })}
      </div>

      {inventoryUnavailable && models.length === 0 ? null : refreshing && models.length === 0 ? (
        <p className={styles.empty} role="status">{labels.loading}</p>
      ) : models.length === 0 ? (
        <p className={styles.empty}>{labels.empty}</p>
      ) : (
        <div className={`${styles.modelList} ${refreshing ? styles.refreshing : ''}`}>
          {models.map((model) => (
            <div className={styles.modelRow} key={`${model.category}/${model.filename}`}>
              <span className={styles.modelName}>{model.category}/{model.filename}</span>
              <span>{formatComfyUIModelSize(model.sizeBytes)}</span>
              {onDeleteModel && (
                <Button
                  variant="outline"
                  type="button"
                  size="sm"
                  onClick={() => void onDeleteModel(model)}
                  disabled={deleteBusy}
                >
                  {labels.delete}
                </Button>
              )}
            </div>
          ))}
          {refreshing && (
            <div className={styles.listOverlay} aria-hidden="true">
              <span className="spinner" />
            </div>
          )}
        </div>
      )}
    </section>
  );
}
