/**
 * Image generate/edit — two-column layout (mobile first):
 *   mobile: compact preview (top) + prompt + parameters + generate
 *   >= 769px: [compact top-aligned preview | full-height main column]
 * Setting rows are flex: the label hugs the right-packed control with a
 * 12px gap, wrapping below it on narrow screens. Reference images are a
 * chip gate (chips + add chip) feeding the hidden multi-file input — the
 * selection is an array end to end (repeated `image` fields). The preview starts
 * content-sized and height-capped at every width. The
 * preview image opens the shared fullscreen pager (ImageLightbox), the same
 * component history uses.
 */
import { useEffect, useRef, useState } from 'react';
import MenuItem from '@mui/material/MenuItem';
import { Button, SquareSelect, SquareTextArea, SquareTextField } from '@hub/shared';
import { ImageLightbox } from './ImageLightbox';
import { useGenerate } from './contexts/GenerateContext';
import { useConfig } from './config';
import { useT } from './i18n/i18n';
import styles from './GenerateTab.module.css';

/** Small ? button next to a form caption; hover/focus shows the tooltip.
    Mirrors the usage-card-help pattern from UsageTab. */
function FieldHelp({ label, text }: { label: string; text: string }) {
  const t = useT();
  return (
    <span className="usage-card-help-wrap">
      <button type="button" className="usage-card-help" aria-label={t('usage.cardHelp', { label })}>?</button>
      <span className="usage-card-help-tooltip" role="tooltip">{text}</span>
    </span>
  );
}

/** Lightbox snapshot taken when the preview is clicked. */
interface PreviewLightbox {
  urls: (string | null)[];
  format: string;
  active: number;
  stamp: string;
}

export function GenerateTab({ token }: { token: string }) {
  const t = useT();
  const cfg = useConfig(token);
  const {
    form: s, busy, error, prefill, startedAt,
    referenceImages, refUrls, setReferenceImages,
    previewImages: imgs, previewIndex, setPreviewIndex, addReferences, addReference,
    updateForm, consumePrefill, newGeneration, submit,
  } = useGenerate();
  const [, setTick] = useState(0);
  const [paramsOpen, setParamsOpen] = useState(false);
  const [lightbox, setLightbox] = useState<PreviewLightbox | null>(null);
  // Duplicate-reference warning; auto-clears after a few seconds.
  const [refWarn, setRefWarn] = useState<string | null>(null);
  useEffect(() => {
    if (!refWarn) return;
    const id = window.setTimeout(() => setRefWarn(null), 4000);
    return () => clearTimeout(id);
  }, [refWarn]);

  // 1s tick so the "Generating… Xs" label keeps moving while busy.
  useEffect(() => {
    if (!busy) return;
    const id = window.setInterval(() => setTick((x) => x + 1), 1000);
    return () => clearInterval(id);
  }, [busy]);

  // Once config loads, default the model picker if the user hasn't chosen
  // anything yet (or chose a model that's no longer offered).
  useEffect(() => {
    if (!cfg) return;
    if (!s.model || !cfg.image.models.includes(s.model)) {
      updateForm('model', cfg.image.defaultModel);
    }
  }, [cfg, s.model, updateForm]);

  // Clear the prefill slot once it's been applied.
  useEffect(() => {
    if (prefill) consumePrefill();
  }, [prefill, consumePrefill]);

  // On mobile the preview sits at the top of a scrolling page; keep the
  // busy state and the result in view instead of below the fold.
  useEffect(() => {
    if (busy) previewRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [busy]);

  async function onFilesPicked(files: FileList | null) {
    if (!files) return;
    const res = await addReferences(Array.from(files));
    if (res.skipped > 0) setRefWarn(t('image.refWarn.duplicate'));
  }
  function removeRef(idx: number) {
    const next = referenceImages.filter((_, i) => i !== idx);
    setReferenceImages(next);
  }
  const fileInputRef = useRef<HTMLInputElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);

  const effIndex = imgs.length ? Math.min(previewIndex, imgs.length - 1) : 0;
  const current = imgs.length ? imgs[effIndex] : null;
  const ideaCount = imgs.length;

  function previewStamp() {
    return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  }
  function downloadWithUrl(url: string, i: number, format: string, stamp: string) {
    const a = document.createElement('a');
    a.href = url;
    a.download = `image-${stamp}-${i + 1}.${format}`;
    a.click();
  }
  function downloadAt(i: number) {
    const img = imgs[i];
    if (img) downloadWithUrl(img.src, i, img.format, previewStamp());
  }
  async function addToReference(i: number) {
    const img = imgs[i];
    if (!img) return;
    const r = await addReference(img.src, img.format, `image-${previewStamp()}-${i + 1}.${img.format}`);
    if (r === 'duplicate') setRefWarn(t('image.refWarn.duplicate'));
  }
  function openLightbox() {
    if (!imgs.length || !current) return;
    setLightbox({
      urls: imgs.map((im) => (im ? im.src : null)),
      format: current.format,
      active: effIndex,
      stamp: previewStamp(),
    });
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    await submit(token);
  }

  const isLossy = s.output_format === 'jpeg' || s.output_format === 'webp';
  const elapsedSec = busy && startedAt ? Math.round((Date.now() - startedAt) / 1000) : 0;
  const isEdit = referenceImages.length > 0;
  const buttonLabel = busy
    ? (isEdit ? t('image.button.editing', { seconds: elapsedSec }) : t('image.button.generating', { seconds: elapsedSec }))
    : (isEdit ? t('image.button.editWithCount', { count: referenceImages.length }) : t('image.button.generate'));

  return (
    <form className={styles['gen-layout']} onSubmit={onSubmit}>
      {/* Left: preview column. The image opens the shared fullscreen pager. */}
      <div ref={previewRef} className={busy || ideaCount > 0 ? `${styles['gen-preview']} ${styles['gen-preview--active']}` : styles['gen-preview']} aria-label={t('image.preview.label')}>
        {error ? (
          <div className={`error-box ${styles['gen-preview-error']}`}>{error}</div>
        ) : ideaCount > 0 ? (
          <>
            <button
              type="button"
              className={styles['gen-preview-stage']}
              onClick={openLightbox}
              aria-label={t('common.clickToZoom')}
              data-tooltip={t('common.clickToZoom')}
            >
              {current ? (
                <img src={current.src} alt={t('image.preview.alt', { n: effIndex + 1 })} />
              ) : (
                <span className={styles['gen-preview-waiting']}><span className="spinner" />{t('common.waiting')}</span>
              )}
            </button>
            {ideaCount > 1 && (
              <div className={styles['gen-preview-strip']}>
                {imgs.map((im, i) => (
                  <button
                    key={i}
                    type="button"
                    className={`${styles['gen-preview-thumb']}${i === effIndex ? ` ${styles.active}` : ''}`}
                    onClick={() => setPreviewIndex(i)}
                    aria-label={t('image.preview.alt', { n: i + 1 })}
                  >
                    {im ? <img src={im.src} alt="" /> : undefined}
                  </button>
                ))}
              </div>
            )}
            <div className={styles['gen-preview-actions']}>
              <Button type="button" variant="outline" size="sm" disabled={!current} onClick={() => downloadAt(effIndex)}>
                {t('image.preview.download')}
              </Button>
              <Button type="button" variant="outline" size="sm" disabled={!current} onClick={() => void addToReference(effIndex)}>
                {t('image.preview.addToRef')}
              </Button>
            </div>
          </>
        ) : busy ? (
          <div className={styles['gen-preview-waiting']}><span className="spinner" />{t('common.waiting')}</div>
        ) : (
          <div className={styles['gen-preview-empty']}>{t('image.preview.empty')}</div>
        )}
      </div>

      {/* Right: main column — prompt, parameter rows, generate. */}
      <div className={`${styles['gen-main']}${paramsOpen ? ` ${styles['gen-main--expanded']}` : ''}`}>
        <label className={styles['gen-prompt']}>
          <span>{t('common.prompt')}</span>
          <SquareTextArea
            required
            multiline
            value={s.prompt}
            onChange={(e) => updateForm('prompt', e.target.value)}
            placeholder={isEdit ? t('image.field.prompt.placeholder.edit') : t('image.field.prompt.placeholder.gen')}
          />
        </label>

        <div className={styles['gen-params']}>
          {/* Reference images: always visible, first row. The chip gate is
              the row control; the hidden input is array-fed (`image` /
              `image`) end to end. */}
          <div className={`${styles['gen-row']} gen-row--refs`}>
            <span className={styles['gen-label']}>
              <span className={styles['gen-caption-row']}>
                {t('image.field.referenceImages')}
                <FieldHelp label={t('image.field.referenceImages')} text={t('image.field.referenceImages.help')} />
              </span>
            </span>
            <div className={styles['gen-ctl']}>
              <div className={styles['refs-box']}>
                {referenceImages.map((f, i) => (
                  <span key={i} className={styles['refs-chip']}>
                    <img src={refUrls[i]} alt={f.name} />
                    <button
                      type="button"
                      className={styles['refs-chip-remove']}
                      onClick={() => removeRef(i)}
                      data-tooltip={`${t('image.field.refRemoveTitle')} ${f.name}`}
                      aria-label={`${t('image.field.refRemoveTitle')} ${f.name}`}
                    >
                      <svg viewBox="0 0 12 12" width="9" height="9" aria-hidden="true">
                        <path d="M1 1l10 10M11 1L1 11" stroke="currentColor" strokeWidth="1.5" />
                      </svg>
                    </button>
                  </span>
                ))}
                <button
                  type="button"
                  className={styles['refs-add']}
                  onClick={() => fileInputRef.current?.click()}
                  data-tooltip={t('image.field.refAdd')}
                  aria-label={t('image.field.refAdd')}
                >
                  <svg viewBox="0 0 12 12" width="14" height="14" aria-hidden="true">
                    <path d="M6 1v10M1 6h10" stroke="currentColor" strokeWidth="1.5" />
                  </svg>
                </button>
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                aria-label={t('image.field.refAdd')}
                className={styles['file-picker-native']}
                onChange={(e) => { void onFilesPicked(e.target.files); e.target.value = ''; }}
              />
            </div>
          </div>
          {refWarn && <div className={styles['refs-warn']} role="status">{refWarn}</div>}

          {/* Base rows: model / size / n always stay visible. */}
          <div className={styles['gen-row']}>
            <span className={styles['gen-label']} id="gen-field-model">{t('image.field.model')}</span>
            <div className={styles['gen-ctl']}>
              <SquareSelect labelId="gen-field-model" value={s.model} disabled={!cfg} onChange={(v) => updateForm('model', v)}>
                {(cfg?.image.models ?? []).map((m) => (
                  <MenuItem key={m} value={m}>{m}</MenuItem>
                ))}
              </SquareSelect>
            </div>
          </div>
          <div className={styles['gen-row']}>
            <span className={styles['gen-label']} id="gen-field-size">{t('image.field.size')}</span>
            <div className={styles['gen-ctl']}>
              <SquareSelect labelId="gen-field-size" value={s.size} onChange={(v) => updateForm('size', v)}>
                <MenuItem value="auto">{t('image.field.size.auto')}</MenuItem>
                <MenuItem value="1024x1024">1024x1024</MenuItem>
                <MenuItem value="1024x1536">{t('image.field.size.portrait')}</MenuItem>
                <MenuItem value="1536x1024">{t('image.field.size.landscape')}</MenuItem>
              </SquareSelect>
            </div>
          </div>
          <div className={styles['gen-row']}>
            <span className={styles['gen-label']}>{t('image.field.n')}</span>
            <div className={styles['gen-ctl']}>
              <SquareTextField
                inputProps={{ inputMode: 'numeric', min: 1, max: 10 }}
                value={s.n}
                onChange={(e) => updateForm('n', Number(e.target.value))}
              />
            </div>
          </div>

          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={styles['gen-params-toggle']}
            aria-expanded={paramsOpen}
            onClick={() => setParamsOpen((v) => !v)}
          >
            {paramsOpen ? t('common.fewerParams') : t('common.moreParams')}
          </Button>

          {paramsOpen && (
            <>
              <div className={styles['gen-row']}>
                <span className={styles['gen-label']} id="gen-field-quality">{t('image.field.quality')}</span>
                <div className={styles['gen-ctl']}>
                  <SquareSelect labelId="gen-field-quality" value={s.quality} onChange={(v) => updateForm('quality', v)}>
                    <MenuItem value="auto">{t('image.field.quality.auto')}</MenuItem>
                    <MenuItem value="low">{t('image.field.quality.low')}</MenuItem>
                    <MenuItem value="medium">{t('image.field.quality.medium')}</MenuItem>
                    <MenuItem value="high">{t('image.field.quality.high')}</MenuItem>
                  </SquareSelect>
                </div>
              </div>
              <div className={styles['gen-row']}>
                <span className={styles['gen-label']} id="gen-field-format">{t('image.field.outputFormat')}</span>
                <div className={styles['gen-ctl']}>
                  <SquareSelect labelId="gen-field-format" value={s.output_format} onChange={(v) => updateForm('output_format', v)}>
                    <MenuItem value="png">png</MenuItem>
                    <MenuItem value="jpeg">jpeg</MenuItem>
                    <MenuItem value="webp">webp</MenuItem>
                  </SquareSelect>
                </div>
              </div>
              {isLossy && (
                <div className={styles['gen-row']}>
                  <span className={styles['gen-label']}>{t('image.field.compression')}</span>
                  <div className={styles['gen-ctl']}>
                    <SquareTextField
                      inputProps={{ inputMode: 'numeric', min: 0, max: 100 }}
                      value={s.output_compression}
                      onChange={(e) => updateForm('output_compression', Number(e.target.value))}
                    />
                  </div>
                </div>
              )}
              <div className={styles['gen-row']}>
                <span className={styles['gen-label']} id="gen-field-background">{t('image.field.background')}</span>
                <div className={styles['gen-ctl']}>
                  <SquareSelect labelId="gen-field-background" value={s.background} onChange={(v) => updateForm('background', v)}>
                    <MenuItem value="auto">{t('image.field.background.auto')}</MenuItem>
                    <MenuItem value="transparent">{t('image.field.background.transparent')}</MenuItem>
                    <MenuItem value="opaque">{t('image.field.background.opaque')}</MenuItem>
                  </SquareSelect>
                </div>
              </div>
              <div className={styles['gen-row']}>
                <span className={styles['gen-label']}>
                  <span className={styles['gen-caption-row']}>
                    <span id="gen-field-moderation">{t('image.field.moderation')}</span>
                    <FieldHelp label={t('image.field.moderation')} text={t('image.field.moderation.help')} />
                  </span>
                </span>
                <div className={styles['gen-ctl']}>
                  <SquareSelect labelId="gen-field-moderation" value={s.moderation} onChange={(v) => updateForm('moderation', v)}>
                    <MenuItem value="auto">{t('image.field.moderation.auto')}</MenuItem>
                    <MenuItem value="low">{t('image.field.moderation.low')}</MenuItem>
                  </SquareSelect>
                </div>
              </div>
            </>
          )}
        </div>

        <div className={styles['gen-toolbar']}>
          <Button type="button" variant="outline" disabled={busy} onClick={newGeneration}>
            {t('common.new')}
          </Button>
          <Button type="submit" variant="primary" disabled={busy || !cfg}>
            {buttonLabel}
          </Button>
        </div>
      </div>

      {lightbox && (
        <ImageLightbox
          urls={lightbox.urls}
          activeIndex={lightbox.active}
          name={(i) => `image-${lightbox.stamp}-${i + 1}.${lightbox.format}`}
          alt={(i) => t('image.preview.alt', { n: i + 1 })}
          onDownload={(i, url) => downloadWithUrl(url, i, lightbox.format, lightbox.stamp)}
          onClose={() => setLightbox(null)}
        />
      )}
    </form>
  );
}
