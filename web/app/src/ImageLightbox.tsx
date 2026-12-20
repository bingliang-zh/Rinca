/**
 * Shared fullscreen image preview. One component for every catalog: the
 * image generate preview column AND history items both open this
 * (web/shared/DESIGN.md, section 12).
 *
 * Paging: when the caller supplies more than one URL the lightbox shows
 * prev/next arrows (and ArrowLeft/ArrowRight keys) plus a thumbnail strip
 * directly under the image, above the bottom bar. History supplies separate
 * cached thumbnail URLs for that strip, so paging never loads an original
 * just to draw a small preview. The arrows stay mounted
 * while paging is possible and are only disabled at either end —
 * unmounting them let a fast click at the end leak through to the backdrop
 * and close the lightbox. URL states per index: undefined = still loading,
 * null = unavailable, string = show it.
 *
 * Dismiss: the top-right close button, the Escape key, or a click on blank
 * backdrop (the stage gap around the image, the strip's empty space, or the
 * bottom bar's empty space).
 *
 * Blob ownership: when `owned` is true the caller transfers its blob: URLs
 * (both originals and strip thumbnails) to the pager, which revokes them on
 * close; data: URLs and caller-owned blob: URLs are passed through untouched.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useT } from './i18n/i18n';
import styles from './ImageLightbox.module.css';

/** undefined = loading, null = missing, string = ready. */
type LightboxUrl = string | null | undefined;

export function ImageLightbox({
  urls,
  thumbnailUrls,
  activeIndex = 0,
  owned = false,
  name,
  alt,
  onDownload,
  onIndexChange,
  onClose,
}: {
  urls: LightboxUrl[];
  /** Small previews for the strip, independent from full-resolution URLs. */
  thumbnailUrls?: LightboxUrl[];
  activeIndex?: number;
  owned?: boolean;
  /** Display name for the bottom bar / download. */
  name: (index: number) => string;
  alt: (index: number) => string;
  /** Download the active image. The lightbox stays open. */
  onDownload: (index: number, url: string) => void;
  onIndexChange?: (index: number) => void;
  onClose: () => void;
}) {
  const t = useT();
  const count = urls.length;
  const [index, setIndex] = useState(() => Math.max(0, Math.min(activeIndex, count - 1)));
  const urlsRef = useRef<LightboxUrl[]>(urls);
  const thumbnailsRef = useRef<LightboxUrl[]>(thumbnailUrls ?? []);
  urlsRef.current = urls;
  thumbnailsRef.current = thumbnailUrls ?? [];

  // Revoke object URLs this component loaded, on unmount.
  useEffect(() => () => {
    if (!owned) return;
    for (const u of [...urlsRef.current, ...thumbnailsRef.current]) {
      if (typeof u === 'string' && u.startsWith('blob:')) URL.revokeObjectURL(u);
    }
  }, [owned]);

  const navigate = useCallback((i: number) => {
    const next = Math.max(0, Math.min(i, count - 1));
    setIndex(next);
    onIndexChange?.(next);
  }, [count, onIndexChange]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowLeft') navigate(index - 1);
      else if (e.key === 'ArrowRight') navigate(index + 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, navigate, onClose]);

  const url = urls[index];

  // Blank-backdrop dismiss: the root is the whole overlay, so a backdrop
  // click targets the root itself or a container row (stage / strip / bar)
  // in its empty space. Interactive children have their own targets, so
  // they never dismiss.
  function handleBackdropClick(e: React.MouseEvent<HTMLDivElement>) {
    const target = e.target as HTMLElement;
    if (target === e.currentTarget || target.hasAttribute('data-lightbox-dismiss-area')) onClose();
  }

  return (
    <div className={styles.lightbox} role="dialog" aria-modal="true" aria-label={alt(index)} onClick={handleBackdropClick}>
      <button
        type="button"
        className={styles.close}
        onClick={onClose}
        aria-label={t('imageHistory.previewClose')}
      >
        {t('imageHistory.closeGlyph')}
      </button>
      <div className={styles.stage} data-lightbox-dismiss-area="">
        {count > 1 && (
          <button
            type="button"
            className={`${styles.nav} ${styles.previous}`}
            disabled={index === 0}
            onClick={() => navigate(index - 1)}
            aria-label={t('common.prevImage')}
          >
            &#8592;
          </button>
        )}
        {url ? (
          <img className={styles.image} src={url} alt={alt(index)} />
        ) : url === null ? (
          <div className="img-lightbox-missing">{t('imageHistory.imageMissingTitle')}</div>
        ) : (
          <div className={styles.loading}><span className="spinner" />{t('common.loading')}</div>
        )}
        {count > 1 && (
          <button
            type="button"
            className={`${styles.nav} ${styles.next}`}
            disabled={index === count - 1}
            onClick={() => navigate(index + 1)}
            aria-label={t('common.nextImage')}
          >
            &#8594;
          </button>
        )}
      </div>
      {count > 1 && (
        <div className={styles.strip} data-lightbox-dismiss-area="">
          {urls.map((u, i) => (
            <button
              key={i}
              type="button"
              className={[styles.thumb, i === index && styles.active].filter(Boolean).join(' ')}
              onClick={() => navigate(i)}
              aria-label={alt(i)}
            >
              {(thumbnailUrls ? thumbnailUrls[i] : u) != null
                ? <img src={(thumbnailUrls ? thumbnailUrls[i] : u)!} alt="" />
                : undefined}
            </button>
          ))}
        </div>
      )}
      <div className={styles.bar} data-lightbox-dismiss-area="">
        <span className={styles.file} data-tooltip={name(index)}>{name(index)}</span>
        {count > 1 && (
          <span className={styles.counter}>{t('imageHistory.counter', { n: index + 1, total: count })}</span>
        )}
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.button}
            disabled={!url}
            onClick={() => { if (url) onDownload(index, url); }}
          >
            {t('common.download')}
          </button>
        </div>
      </div>
    </div>
  );
}
