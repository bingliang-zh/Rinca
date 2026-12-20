// @ts-expect-error Vitest runs this source-level style regression in Node; the app bundle only ships browser typings.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const generateSource = readFileSync(new URL('./GenerateTab.tsx', import.meta.url), 'utf8');
const ttsStyles = readFileSync(new URL('./SpeechPage.module.css', import.meta.url), 'utf8');
const genStyles = readFileSync(new URL('./GenerateTab.module.css', import.meta.url), 'utf8');

it('right-aligns the TTS New and Generate group at desktop and mobile widths', () => {
  expect(ttsStyles).toMatch(/\.tts-actions \{[^}]*justify-content: flex-end;/);
  expect(ttsStyles).toMatch(/\.tts-action-buttons \{[^}]*justify-content: flex-end;/);
});
const sharedStyles = readFileSync(new URL('../../shared/src/styles.module.css', import.meta.url), 'utf8').replace(/:global\(([^{}]+)\)\s*(?=\{)/g, '\n$1 ');
const lightboxSource = readFileSync(new URL('./ImageLightbox.tsx', import.meta.url), 'utf8');
const lightboxStyles = readFileSync(new URL('./ImageLightbox.module.css', import.meta.url), 'utf8');
const imageHistorySource = readFileSync(new URL('./ImageHistoryPanel.tsx', import.meta.url), 'utf8');
const chatHistorySource = readFileSync(new URL('./ChatHistoryPanel.tsx', import.meta.url), 'utf8');
const imagePageSource = readFileSync(new URL('./ImagePage.tsx', import.meta.url), 'utf8');
const generateContextSource = readFileSync(new URL('./contexts/GenerateContext.tsx', import.meta.url), 'utf8');

describe('image generate form layout (two-column, mobile first)', () => {
  it('fills the desktop form but keeps the preview compact at every width', () => {
    expect(generateSource).toContain("className={styles['gen-layout']}");
    expect(generateSource).toMatch(/className=\{`\$\{styles\['gen-main'\]\}\$\{paramsOpen/);
    expect(genStyles).toMatch(/\.gen-layout \{[\s\S]*flex-direction: column;[\s\S]*align-items: stretch;[\s\S]*min-height: 100%;[\s\S]*\}/);
    expect(genStyles).toContain('background: none; border: 0; padding: 0;');
    expect(genStyles).toMatch(/@media \(min-width: 769px\) \{[\s\S]*flex-direction: row;[\s\S]*\}/);
    expect(genStyles).toMatch(/\.gen-preview \{[\s\S]*max-height: 520px; align-self: flex-start;[\s\S]*\}/);
    // Desktop: only the form stretches; square and landscape previews stay top-aligned and bounded.
    expect(genStyles).toContain('.gen-preview { order: 1; flex: 0 1 36%; max-width: 45%; min-width: 280px; }');
    expect(genStyles).not.toMatch(/\.gen-preview \{[^}]*max-height: none/);
    expect(genStyles).not.toMatch(/\.gen-preview \{[^}]*align-self: stretch/);
    expect(genStyles).toContain('.gen-main { order: 2; flex: 1 1 auto; }');
    // Mobile: compact preview first (result face), control column second.
    expect(genStyles).toMatch(/\.gen-preview \{\n  order: 1;/);
    expect(genStyles).toMatch(/\.gen-main \{\n  order: 2;/);
    expect(genStyles).toMatch(/\.gen-main \{[\s\S]*overflow: visible;[\s\S]*\}/);
  });

  it('hugs each label to the right-packed control with a fixed 12px gap', () => {
    expect(generateSource).toContain("className={styles['gen-params']}");
    expect(generateSource).toContain("className={styles['gen-row']}");
    expect(generateSource).toContain("<span className={styles['gen-label']} id=\"gen-field-model\">{t('image.field.model')}</span>");
    expect(generateSource).toContain("<span className={styles['gen-label']} id=\"gen-field-size\">{t('image.field.size')}</span>");
    expect(generateSource).toContain("<span className={styles['gen-label']}>{t('image.field.n')}</span>");
    // Flex row: the label (margin-left: auto) hugs the control; when the
    // row cannot fit, the control wraps to its own line below the label.
    expect(genStyles).toMatch(/\.gen-row \{\n  display: flex; flex-wrap: wrap; align-items: center;[\s\S]*justify-content: flex-end;\n  column-gap: 12px; row-gap: 8px;\n  min-width: 0;\n\}/);
    expect(genStyles).toContain('.gen-label { margin-left: auto; min-width: 0; text-align: right; }');
    // The MUI row roots span whatever width their gate resolves; the
    // gate is what right-packs them.
    expect(genStyles).toContain('.gen-row :global(.MuiInputBase-root) { width: 100%; min-width: 0; }');
    // The prompt is a real multiline field — a stretched single-line
    // input would center its placeholder in a meter-tall box.
    expect(generateSource).toMatch(/<SquareTextArea\s+required\s+multiline/);
  });

  it('collapses the advanced rows; model / size / n always stay visible', () => {
    expect(generateSource).toContain("className={styles['gen-params-toggle']}");
    expect(generateSource).toContain('aria-expanded={paramsOpen}');
    expect(generateSource).toContain("t('common.moreParams')");
    expect(generateSource).toContain("t('common.fewerParams')");
    expect(genStyles).toContain('.gen-params-toggle { flex-basis: 100%; justify-self: start; }');
  });

  it('keeps reference images as the always-visible first row, above model', () => {
    const refs = generateSource.indexOf('gen-row--refs');
    const model = generateSource.indexOf('id="gen-field-model"');
    const toggle = generateSource.indexOf('gen-params-toggle');
    expect(refs).toBeGreaterThan(-1);
    expect(refs).toBeLessThan(model);
    expect(refs).toBeLessThan(toggle);
  });

  it('right-packs every row control in a 120-240px flex gate', () => {
    // Nine row controls: refs, model, size, n, quality, format,
    // compression, background, moderation.
    expect((generateSource.match(/className=\{styles\['gen-ctl'\]\}/g) ?? []).length).toBe(9);
    // The wrapper is the flex item with the sizing spec; the control fills
    // it, so all row controls share one width (240 on wide lines, 120 squeezed).
    expect(genStyles).toContain('.gen-ctl { flex: 0 1 240px; max-width: 240px; min-width: 120px; }');
    expect(genStyles).toContain('.gen-ctl > * { width: 100%; min-width: 0; }');
  });

  it('keeps the prompt compact while the parameters are expanded', () => {
    expect(generateSource).toContain('gen-main--expanded');
    expect(genStyles).toMatch(/\.gen-main--expanded \.gen-prompt \{[\s\S]*min-height: 112px;[\s\S]*\}/);
  });

  it('uses the page body as its only vertical scroll surface', () => {
    expect(genStyles).toMatch(/\.gen-main \{[\s\S]*overflow: visible;[\s\S]*\n\}/);
    expect(genStyles).not.toMatch(/\.gen-main \{[\s\S]*overflow-y: auto;[\s\S]*\n\}/);
  });

  it('makes the preview image a full-surface zoom trigger', () => {
    expect(generateSource).toContain("<button\n              type=\"button\"\n              className={styles['gen-preview-stage']}\n              onClick={openLightbox}");
    expect(generateSource).toContain('aria-label={t(\'common.clickToZoom\')}');
    expect(genStyles).toMatch(/\.gen-preview-stage \{[\s\S]*cursor: zoom-in;[\s\S]*\}/);
    expect(genStyles).toMatch(/\.gen-preview-stage \{[\s\S]*aspect-ratio: 4 \/ 3;[\s\S]*\}/);
    expect(genStyles).toMatch(/\.gen-preview-stage img \{[\s\S]*object-fit: contain;[\s\S]*\}/);
    // The button is inside the form: it must not submit it.
    expect(generateSource).toMatch(/<button\s+type="button"\s+className=\{styles\['gen-preview-stage'\]\}/);
  });

  it('pages the preview strip when n > 1 and keeps the per-image actions', () => {
    expect(generateSource).toContain("className={styles['gen-preview-strip']}");
    expect(generateSource).toContain("className={styles['gen-preview-actions']}");
    expect(generateSource).toContain("t('image.preview.download')");
    expect(generateSource).toContain("t('image.preview.addToRef')");
    // Duplicates are filtered with a warning, not an error.
    expect(generateSource).toContain("t('image.refWarn.duplicate')");
    expect(generateSource).toContain("className={styles['refs-warn']}");
    // flex-wrap is the overflow guard: on any narrower panel the second
    // button wraps to a new row instead of bleeding past the inner right edge.
    expect(genStyles).toContain('.gen-preview-actions { display: flex; flex-wrap: wrap; gap: 8px; }');
    expect(genStyles).toMatch(/\.gen-preview-stage \{[\s\S]*flex: 1 1 auto;[\s\S]*\}/);
  });

  it('keeps the refs row label-less and uses a chip gate for the array', () => {
    // Exactly one <label> may exist on the page: the prompt. The reference
    // row is a plain div — a <label> would re-trigger the hidden file input
    // from any of its descendants.
    expect((generateSource.match(/<label/g) ?? []).length).toBe(1);
    expect(generateSource).toMatch(
      /<div className=\{`\$\{styles\['gen-row'\]\} gen-row--refs`\}>[\s\S]*?<div className=\{styles\['refs-box'\]\}>/,
    );
    // The hidden input is multi-file: the selection array is DOM -> API.
    expect(generateSource).toMatch(/type="file"[\s\S]*?multiple[\s\S]*?className=\{styles\['file-picker-native'\]\}/);
    expect(generateSource).toContain("className={styles['refs-add']}");
    expect(generateSource).toContain("aria-label={t('image.field.refAdd')}");
    // The gate is a standard clamped row control (dashed box, chips, add chip).
    expect(genStyles).toMatch(/\.refs-box \{[\s\S]*border: 1px dashed[\s\S]*\}/);
    expect(genStyles).toContain('.refs-chip-remove {');
    expect(genStyles).toContain('.refs-add {');
    // The old button + status-text picker is retired.
    expect(generateSource).not.toContain('file-picker-status');
    expect(generateSource).not.toContain('refChoose');
  });

  it('keeps the preview inset like the page body and grows when active', () => {
    // Empty state has a compact start; result content controls the height
    // under a strict panel cap.
    expect(generateSource).toMatch(
      /className=\{busy \|\| ideaCount > 0 \? `\$\{styles\['gen-preview'\]\} \$\{styles\['gen-preview--active'\]\}` : styles\['gen-preview'\]\}/,
    );
    expect(genStyles).toMatch(/\.gen-preview \{[\s\S]*padding: 16px 12px;[\s\S]*min-height: 148px;[\s\S]*max-height: 520px;[\s\S]*\}/);
    expect(genStyles).toContain('.gen-preview--active { min-height: 0; }');
    // Mobile flow: on busy the busy state (above the fold) scrolls into view.
    expect(generateSource).toContain("scrollIntoView({ behavior: 'smooth', block: 'nearest' })");
  });

  it('uses plural preview copy and the bare count label in the dictionary', () => {
    const dict = JSON.parse(readFileSync(new URL('./i18n/dict.json', import.meta.url), 'utf8'));
    expect(dict['image.preview.empty'].en).toMatch(/^No image\(s\) yet/);
    expect(dict['image.preview.useAsRef']).toBeUndefined();
    expect(dict['image.preview.addToRef'].en).toBe('Add to reference');
    expect(dict['image.refWarn.duplicate']).toBeDefined();
    expect(dict['image.field.n'].en).toBe('Count');
    expect(dict['image.field.n'].zh).toBe('\u6570\u91cf');
    expect(dict['image.field.refAdd']).toBeDefined();
    expect(dict['image.field.refChoose']).toBeUndefined();
    expect(dict['image.field.refNone']).toBeUndefined();
    expect(dict['image.field.refCount']).toBeUndefined();
  });

  it('explains the reference and moderation fields with the shared help tooltip', () => {
    expect(generateSource).toContain("text={t('image.field.referenceImages.help')}");
    expect(generateSource).toContain("text={t('image.field.moderation.help')}");
    expect(generateSource).toContain("aria-label={t('usage.cardHelp', { label })}");
    // Gen rows keep the shared tooltip anchor (?-anchored, right edge
    // fixed, growing leftward, clamped to min(320px, 70vw)): it is the only
    // variant that cannot push .gen-main's scrollWidth past its client
    // width — right-packed caption rows make a left:0 / rightward-growing
    // tooltip overflow the column (regression, 2026-08-25).
    expect(genStyles).not.toContain('.gen-row .usage-card-help-tooltip');
    expect(genStyles).not.toContain('.gen-row .usage-card-help-wrap');
    // The tooltip geometry is owned by the shared usage stylesheet (spec 46).
    expect(sharedStyles).toContain('.usage-card-help-wrap { position: relative; display: inline-flex; }');
    expect(sharedStyles).toContain('width: max-content; min-width: 240px; max-width: min(320px, 70vw);');
  });

  it('right-aligns the primary action in a wrapping toolbar row', () => {
    expect(generateSource).toContain("className={styles['gen-toolbar']}");
    expect(genStyles).toMatch(/\.gen-toolbar \{[\s\S]*justify-content: flex-end;[\s\S]*flex-wrap: wrap;[\s\S]*\}/);
    expect(genStyles.match(/\.gen-toolbar \{[^}]*\}/)?.[0]).not.toContain('margin-top: auto');
  });

  it('opens the shared fullscreen pager from the preview', () => {
    expect(generateSource).toContain("from './ImageLightbox'");
    expect(generateSource).toContain('urls={lightbox.urls}');
    expect(generateSource).toContain('onDownload={(i, url)');
  });

  it('never renders the redundant provider-side user field', () => {
    expect(generateSource).not.toContain('image.field.user');
  });
});

describe('shared fullscreen pager (ImageLightbox)', () => {
  it('pages, counts, thumbnails and downloads', () => {
    expect(lightboxSource).toContain('ArrowRight');
    // Arrows stay mounted for the whole paging session — a fast click at an
    // end must hit a disabled arrow, never leak to the backdrop and close.
    expect(lightboxSource).toContain('disabled={index === 0}');
    expect(lightboxSource).toContain('disabled={index === count - 1}');
    expect(lightboxSource).not.toContain('index > 0 &&');
    expect(lightboxSource).not.toContain('index < count - 1 &&');
    // One centered stage holds image + arrows; strip sits under the image.
    expect(lightboxSource).toContain('className={styles.stage}');
    expect(lightboxStyles).toContain('.stage {');
    expect(lightboxStyles).toContain('.nav:disabled {');
    expect(lightboxSource).toContain('ArrowLeft');
    expect(lightboxSource).toContain("e.key === 'Escape'");
    expect(lightboxSource).toContain('styles.strip');
    expect(lightboxSource).toContain('styles.previous');
    expect(lightboxSource).toContain('styles.next');
    expect(lightboxSource).toContain("t('imageHistory.counter', { n: index + 1, total: count })");
    expect(lightboxSource).toContain('revokeObjectURL');
    expect(lightboxStyles).toContain('.strip {');
    expect(lightboxStyles).toContain('.counter {');
    expect(lightboxStyles).toContain('.active { border-color: #fff; }');
    expect(lightboxStyles).toContain('.previous { left: 16px; }');
    expect(lightboxStyles).toContain('.next { right: 16px; }');
  });
});

describe('image history pages every image through the shared pager', () => {
  it('loads all entry blobs and passes urls + ownership to the lightbox', () => {
    expect(imageHistorySource).toContain("from './ImageLightbox'");
    expect(imageHistorySource).toContain('urls={lightboxUrls}');
    expect(imageHistorySource).toContain('activeIndex={lightbox.index}');
    expect(imageHistorySource).toContain('owned');
    expect(imageHistorySource).toContain('count={e.imageCount}');
    // Late blob loads are discarded and revoked by a token.
    expect(imageHistorySource).toContain('lightboxTokenRef');
    expect(imageHistorySource).toContain('URL.revokeObjectURL(u)');
  });
});

describe('image history routes and preview actions (spec 47)', () => {
  it('uses the URL as the tab state and returns Reload to Generate with prefill', () => {
    expect(imagePageSource).toContain("location.pathname === '/image/history' ? 'history' : 'image'");
    expect(imagePageSource).toContain("navigate(next === 'history' ? '/image/history' : '/image')");
    expect(imagePageSource).toContain('setPrefill(entry)');
    expect(imagePageSource).toContain("navigate('/image')");
  });

  it('exposes New as the only reset action for defaults, references, and preview', () => {
    expect(generateSource).not.toContain("t('common.clear')");
    expect(generateSource).toContain("t('common.new')");
    expect(generateSource).not.toContain('onClick={clearPreview}');
    expect(generateSource).toContain('onClick={newGeneration}');
    expect(generateContextSource).toMatch(/const clearPreview = useCallback\(\(\) => \{[\s\S]*?clearHistoryPreview\(\);[\s\S]*?setItems\(\[\]\);[\s\S]*?setError\(null\);[\s\S]*?\},/);
    expect(generateContextSource).toMatch(/const newGeneration = useCallback\(\(\) => \{[\s\S]*?clearPreview\(\);[\s\S]*?setForm\(\{ \.\.\.GENERATE_DEFAULTS \}\);[\s\S]*?setReferenceImages\(\[\]\);[\s\S]*?\},/);
    expect(generateContextSource).not.toContain('deleteEntry');

    const dict = JSON.parse(readFileSync(new URL('./i18n/dict.json', import.meta.url), 'utf8'));
    expect(dict['common.clear'].zh).toBe('\u6e05\u7a7a');
    expect(dict['common.resume'].en).toBe('Resume');
    expect(dict['common.resume'].zh).toBe('\u7ee7\u7eed');
  });
});

describe('shared history base (web/shared/DESIGN.md section 12)', () => {
  it('renders both catalogs through HistoryPanel + HistoryItem', () => {
    expect(imageHistorySource).toContain("from './HistoryPanel'");
    expect(imageHistorySource).toContain('<HistoryPanel');
    expect(imageHistorySource).toContain('<HistoryItem');
    expect(chatHistorySource).toContain("from './HistoryPanel'");
    expect(chatHistorySource).toContain('<HistoryPanel');
    expect(chatHistorySource).toContain('<HistoryItem');
    // No catalog re-declares the frame class family.
    expect(imageHistorySource).not.toContain('img-history-header');
    expect(imageHistorySource).not.toContain('img-history-list');
    expect(chatHistorySource).not.toContain('img-history-header');
    expect(chatHistorySource).not.toContain('img-history-list');
  });

  it('zooms previews, downloads via a button and confirms deletes', () => {
    expect(imageHistorySource).toContain("from './ImageLightbox'");
    expect(imageHistorySource).toContain("from './ConfirmDialog'");
    expect(imageHistorySource).toContain("t('imageHistory.thumbTitle')");
    expect(imageHistorySource).toContain("t('common.resume')");
    expect(imageHistorySource).toContain('type="button"');
    expect(imageHistorySource).not.toContain('<a href={url}');
  });

  it('keeps chat rename on the shared item; list order is derived, no drag handle', () => {
    expect(chatHistorySource).not.toContain('drag-handle');
    expect(chatHistorySource).not.toContain('onDragStart');
    expect(chatHistorySource).toContain('RenameInput');
    expect(chatHistorySource).toContain('historyText.editable');
  });
});
