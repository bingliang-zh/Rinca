import historyText from './HistoryTypography.module.css';
import styles from './ImageHistoryPanel.module.css';
import { useEffect, useRef, useState } from 'react';
import LinearProgress from '@mui/material/LinearProgress';
import { ConfirmDialog } from './ConfirmDialog';
import { HistoryItem, HistoryPanel } from './HistoryPanel';
import { ImageLightbox } from './ImageLightbox';
import { Button } from '@hub/shared';
import {
  listHistory, deleteEntry, loadImageUrl, loadThumbnailUrl,
  type HistoryEntry,
} from './imageHistory';
import { imageCloudLoad } from './historyCloudSync';
import { formatBrowserLocalDateTime } from './i18n/dateTime';
import { useLang, useT } from './i18n/i18n';

/** Lightbox target: which entry is zoomed (all its images page). */
interface LightboxTarget { entryId: string; index: number; format: string; count: number }

export function ImageHistoryPanel({
  reloadKey,
  onReuse,
}: {
  /** Bumped by GenerateTab whenever a new entry is added so we re-read. */
  reloadKey: number;
  /** Resume: pushes prompt+params back into the form and loads the
   *  entry's first image into the preview column. */
  onReuse: (entry: HistoryEntry) => void;
}) {
  const t = useT();
  const { lang } = useLang();
  const [entries, setEntries] = useState<HistoryEntry[]>(() => listHistory());
  const [syncError, setSyncError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    setSyncError(null);
    void imageCloudLoad().then((result) => {
      if (!active || result !== 'server') return;
      setEntries(listHistory());
    });
    return () => { active = false; };
  }, [reloadKey]);

  // Only the visible original is hydrated. The strip uses separately cached
  // previews; the pager owns URLs and late reads are discarded on close.
  const [lightbox, setLightbox] = useState<LightboxTarget | null>(null);
  const [lightboxUrls, setLightboxUrls] = useState<(string | null | undefined)[]>([]);
  const [lightboxThumbs, setLightboxThumbs] = useState<(string | null | undefined)[]>([]);
  const lightboxTokenRef = useRef(0);
  const pendingFullRef = useRef<Set<number>>(new Set());

  function openPreview(entryId: string, index: number, format: string, count: number) {
    lightboxTokenRef.current += 1;
    const token = lightboxTokenRef.current;
    pendingFullRef.current.clear();
    setLightbox({ entryId, index, format, count });
    setLightboxUrls(Array.from({ length: count }, () => undefined));
    setLightboxThumbs(Array.from({ length: count }, () => undefined));
    void Promise.all(Array.from({ length: count }, (_, i) => loadThumbnailUrl(entryId, i))).then((all) => {
      if (token !== lightboxTokenRef.current) {
        all.forEach((u) => { if (u) URL.revokeObjectURL(u); });
        return;
      }
      setLightboxThumbs(all);
    }).catch(() => {
      if (token === lightboxTokenRef.current) {
        setLightboxThumbs(Array.from({ length: count }, () => null));
      }
    });
  }

  useEffect(() => {
    if (!lightbox) return;
    const { entryId, index } = lightbox;
    if (lightboxUrls[index] !== undefined || pendingFullRef.current.has(index)) return;
    pendingFullRef.current.add(index);
    const token = lightboxTokenRef.current;
    void loadImageUrl(entryId, index).then((url) => {
      if (token !== lightboxTokenRef.current) {
        if (url) URL.revokeObjectURL(url);
        return;
      }
      setLightboxUrls((current) => {
        const next = [...current];
        next[index] = url;
        return next;
      });
    }).catch(() => {
      if (token === lightboxTokenRef.current) {
        setLightboxUrls((current) => {
          const next = [...current];
          next[index] = null;
          return next;
        });
      }
    }).finally(() => {
      if (token === lightboxTokenRef.current) pendingFullRef.current.delete(index);
    });
  }, [lightbox, lightboxUrls]);

  function closePreview() {
    lightboxTokenRef.current += 1;
    pendingFullRef.current.clear();
    setLightbox(null);
    setLightboxUrls([]);
    setLightboxThumbs([]);
  }

  // Discard in-flight loads on unmount; the open pager revokes its own
  // object URLs (owned).
  useEffect(() => {
    return () => { lightboxTokenRef.current += 1; };
  }, []);

  // Item delete is destructive, so it asks first via the shared dialog.
  const [pendingDelete, setPendingDelete] = useState<HistoryEntry | null>(null);
  async function confirmDelete() {
    const target = pendingDelete;
    setPendingDelete(null);
    if (!target) return;
    try {
      setEntries(await deleteEntry(target.id));
      setSyncError(null);
    } catch {
      setSyncError(t('imageHistory.syncError'));
    }
  }

  const thumbName = (entryId: string, index: number, format: string) =>
    `image-${entryId.slice(0, 8)}-${index + 1}.${format}`;

  function downloadBlob(url: string, name: string) {
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
  }

  // Download each original separately, with no archive or batch action.
  async function downloadEntry(entry: HistoryEntry) {
    try {
      for (let i = 0; i < entry.imageCount; i++) {
        const url = await loadImageUrl(entry.id, i);
        if (!url) throw new Error('Unable to download this image.');
        const title = entry.prompt.replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 60).replace(/^-|-$/g, '') || 'image';
        downloadBlob(url, `${title}-${i + 1}.${entry.format}`);
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      setSyncError(null);
    } catch {
      setSyncError(t('imageHistory.syncError'));
    }
  }

  return (
    <>
      {syncError && <div className="history-error" role="status">{syncError}</div>}
      <HistoryPanel
        count={entries.length}
        emptyText={t('imageHistory.empty')}
      >
        {entries.map((e) => (
          <HistoryItem
            key={e.id}
            leading={
              <div className={styles.thumbs}>
                {Array.from({ length: e.imageCount }, (_, i) => (
                  <LazyThumb key={i} entryId={e.id} index={i} format={e.format} count={e.imageCount} onPreview={openPreview} />
                ))}
              </div>
            }
            body={
              <>
                <div className={historyText.title} data-tooltip={e.prompt}>{e.prompt}</div>
                <div className={historyText.meta}>
                  <time dateTime={new Date(e.createdAt).toISOString()}>
                    {/* 24h clock: data views must not show AM/PM locale strings (DESIGN.md, times rule) */}
                    {formatBrowserLocalDateTime(e.createdAt, lang, { hour12: false })}
                  </time>{' · '}{e.params.size} · {e.params.quality}
                  {e.params.n > 1 ? ` · ${t('imageHistory.count', { count: e.params.n })}` : ''}
                </div>
              </>
            }
            actions={
              <>
                <Button variant="outline" size="sm" onClick={() => onReuse(e)}>{t('common.resume')}</Button>
                <Button variant="outline" size="sm" onClick={() => void downloadEntry(e)}>
                  {t('common.download')}
                </Button>
                <Button variant="danger" size="sm" onClick={() => setPendingDelete(e)}>{t('common.delete')}</Button>
              </>
            }
          />
        ))}
      </HistoryPanel>

      {lightbox && (
        <ImageLightbox
          urls={lightboxUrls}
          thumbnailUrls={lightboxThumbs}
          activeIndex={lightbox.index}
          owned
          name={(i) => thumbName(lightbox.entryId, i, lightbox.format)}
          alt={(i) => t('imageHistory.thumbAlt', { n: i + 1 })}
          onDownload={(i, url) => downloadBlob(url, thumbName(lightbox.entryId, i, lightbox.format))}
          onIndexChange={(index) => setLightbox((current) => current ? { ...current, index } : null)}
          onClose={closePreview}
        />
      )}

      <ConfirmDialog
        open={pendingDelete !== null}
        title={t('imageHistory.deleteTitle')}
        message={t('imageHistory.deleteMessage')}
        confirmLabel={t('common.delete')}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setPendingDelete(null)}
      />
    </>
  );
}

/** Lazy thumbnail: the blob loads only when it nears the viewport. The
 *  element is a <button> — click = zoom preview, never a download link. */
function LazyThumb({
  entryId, index, format, count, onPreview,
}: {
  entryId: string;
  index: number;
  format: string;
  count: number;
  onPreview: (entryId: string, index: number, format: string, count: number) => void;
}) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const ownedUrlRef = useRef<string | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || url || missing) return;
    let active = true;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          io.disconnect();
          setLoading(true);
          setProgress(null);
          loadThumbnailUrl(entryId, index, (loadedBytes, totalBytes) => {
            if (active && totalBytes > 0) {
              setProgress(Math.min(100, (loadedBytes / totalBytes) * 100));
            }
          }).then((u) => {
            if (!active) {
              if (u) URL.revokeObjectURL(u);
              return;
            }
            if (!u) {
              setMissing(true);
              return;
            }
            ownedUrlRef.current = u;
            setUrl(u);
          }).catch(() => {
            if (active) setMissing(true);
          }).finally(() => {
            if (active) setLoading(false);
          });
        }
      },
      { rootMargin: '400px' },
    );
    io.observe(el);
    return () => {
      active = false;
      io.disconnect();
    };
  }, [entryId, index, url, missing]);

  useEffect(() => {
    return () => {
      if (ownedUrlRef.current) URL.revokeObjectURL(ownedUrlRef.current);
    };
  }, []);

  if (url) {
    return (
      <button
        type="button"
        ref={ref as any}
        data-tooltip={t('imageHistory.thumbTitle')}
        aria-label={t('imageHistory.thumbTitle')}
        onClick={() => onPreview(entryId, index, format, count)}
      >
        <img
          src={url}
          alt={t('imageHistory.thumbAlt', { n: index + 1 })}
          loading="lazy"
          onError={() => {
            setMissing(true);
            if (ownedUrlRef.current) URL.revokeObjectURL(ownedUrlRef.current);
            ownedUrlRef.current = null;
            setUrl(null);
          }}
        />
      </button>
    );
  }
  return (
    <div ref={ref} className={styles.missing} data-image-history-missing data-tooltip={missing ? t('imageHistory.imageMissingTitle') : t('common.loading')}>
      {missing
        ? <span aria-label={t('imageHistory.imageMissingTitle')}>!</span>
        : (
          <span className={styles.loading} data-image-history-loading role="status" aria-label={t('common.loading')}>
            <LinearProgress
              variant={progress === null ? 'indeterminate' : 'determinate'}
              value={progress ?? undefined}
              aria-label={loading ? (progress === null ? t('common.loading') : `${Math.round(progress)}%`) : undefined}
            />
          </span>
        )}
    </div>
  );
}
