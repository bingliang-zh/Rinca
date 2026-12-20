export type ComfyUIModelDownloadStatus =
  | 'queued'
  | 'running'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface ComfyUIModel {
  category: string;
  filename: string;
  sizeBytes: number;
  modifiedAt: number;
}

export interface ComfyUIModelDownload {
  jobId: string;
  status: ComfyUIModelDownloadStatus;
  category: string;
  filename: string;
  downloadedBytes: number;
  totalBytes: number | null;
  startedAt: number;
  updatedAt: number;
  completedAt: number | null;
  error: string | null;
  canCancel?: boolean;
}

export interface ComfyUIModelDownloadInput {
  category: string;
  filename: string;
  url: string;
}

export function formatComfyUIModelSize(sizeBytes: number): string {
  if (!Number.isFinite(sizeBytes) || sizeBytes < 0) return '—';
  if (sizeBytes < 1024 ** 2) return `${Math.round(sizeBytes / 1024)} KB`;
  if (sizeBytes < 1024 ** 3) return `${(sizeBytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(sizeBytes / 1024 ** 3).toFixed(2)} GB`;
}

export function comfyUIModelDownloadPercent(
  download: Pick<ComfyUIModelDownload, 'downloadedBytes' | 'totalBytes'>,
): number | null {
  if (!Number.isFinite(download.totalBytes) || (download.totalBytes ?? 0) <= 0) return null;
  return Math.min(100, Math.max(0, Math.round(
    (download.downloadedBytes / (download.totalBytes ?? 1)) * 100,
  )));
}

export function isComfyUIModelDownloadActive(
  status: ComfyUIModelDownloadStatus,
): boolean {
  return status === 'queued' || status === 'running' || status === 'cancelling';
}
