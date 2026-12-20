/**
 * Holds all generate-tab state (form, items, busy, error) plus the
 * in-flight request. Lives at App level so navigating away from /image
 * does NOT cancel the request or wipe results.
 *
 * Note: streaming + partial_images are NOT supported by the Azure
 * gpt-image-* REST endpoint (per Microsoft docs). We only do buffered
 * generations; the UI shows a single "Generating…" indicator.
 */
import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
  type ReactNode,
} from 'react';
import { generateImage, editImage, type ImageItem } from '../api';
import { loadImageUrl, type HistoryEntry } from '../imageHistory';
import { imageCloudLoad } from '../historyCloudSync';

export interface GenerateForm {
  prompt: string;
  size: string;
  n: number;
  quality: string;
  output_format: string;
  output_compression: number;
  background: string;
  moderation: string;
  model: string;
}

export const GENERATE_DEFAULTS: GenerateForm = {
  prompt: '',
  size: '1024x1024',
  n: 1,
  quality: 'auto',
  output_format: 'png',
  output_compression: 80,
  background: 'auto',
  moderation: 'auto',
  model: '',
};

/** localStorage key for the persisted image form (spec: remember all image
 *  options across visits). Reference images are deliberately NOT part of it. */
export const IMAGE_FORM_KEY = 'ai-proxy-hub.image.form';

const IMAGE_FORM_STR_KEYS = ['prompt', 'size', 'quality', 'output_format', 'background', 'moderation', 'model'] as const;

/** Restore the saved image form; unknown keys, wrong types, out-of-range
 *  numbers and corrupt JSON all fall back to the defaults, so stale or
 *  hand-edited storage can never break the form. An invalid `model` is
 *  kept as-is here — GenerateTab re-validates it against the live config
 *  and re-persists the corrected value. */
export function loadImageForm(): GenerateForm {
  const form = { ...GENERATE_DEFAULTS };
  try {
    const raw = localStorage.getItem(IMAGE_FORM_KEY);
    if (!raw) return form;
    const saved = JSON.parse(raw) as unknown;
    if (typeof saved !== 'object' || saved === null) return form;
    const rec = saved as Record<string, unknown>;
    for (const k of IMAGE_FORM_STR_KEYS) {
      if (typeof rec[k] === 'string') form[k] = rec[k] as string;
    }
    if (typeof rec.n === 'number' && Number.isFinite(rec.n)) {
      form.n = Math.min(10, Math.max(1, Math.round(rec.n)));
    }
    if (typeof rec.output_compression === 'number' && Number.isFinite(rec.output_compression)) {
      form.output_compression = Math.min(100, Math.max(0, Math.round(rec.output_compression)));
    }
  } catch { /* unavailable or corrupt storage: defaults */ }
  return form;
}

export interface PreviewImage {
  src: string;
  /** Format token that doubles as the file extension: png | jpeg | webp. */
  format: string;
  /** True when src is an object URL the context must revoke. */
  revocable: boolean;
}

export interface GenerateContextValue {
  form: GenerateForm;
  /** Optional reference image(s). When non-empty, submit() routes to /edits. */
  referenceImages: File[];
  /** Object URLs for `referenceImages` (same order). Provider-level so the
   *  chips survive GenerateTab remounts across tab switches. */
  refUrls: string[];
  items: ImageItem[];
  busy: boolean;
  error: string | null;
  startedAt: number | null;
  /** Bumped each time a generation is saved into history, so the
   *  ImageHistoryPanel can re-read storage. */
  historyVersion: number;
  /** When set, GenerateTab applies these params on next render. */
  prefill: HistoryEntry | null;
  /** Every image the preview column can show: the fresh results, or all
   *  images of a resumed history entry (n > 1 pages). Slots are null while
   *  a resumed blob is still loading, and empty while idle. */
  previewImages: (PreviewImage | null)[];
  previewIndex: number;
  setPreviewIndex: (i: number) => void;
  /** Append reference images, deduped by content hash. Duplicates are
   *  filtered out (not an error); reports how many landed / were skipped. */
  addReferences: (files: File[]) => Promise<{ added: number; skipped: number }>;
  /** Append one remote / data: URL image to the references. */
  addReference: (src: string, format: string, name: string) => Promise<'added' | 'duplicate' | 'error'>;

  updateForm: <K extends keyof GenerateForm>(k: K, v: GenerateForm[K]) => void;
  setReferenceImages: (files: File[]) => void;
  setPrefill: (entry: HistoryEntry | null) => void;
  consumePrefill: () => void;
  clearPreview: () => void;
  newGeneration: () => void;
  submit: (token: string) => Promise<void>;
}

const Ctx = createContext<GenerateContextValue | null>(null);

function buildBody(s: GenerateForm): Record<string, unknown> {
  const body: Record<string, unknown> = { prompt: s.prompt, n: s.n };
  if (s.size !== 'auto') body.size = s.size;
  if (s.quality !== 'auto') body.quality = s.quality;
  if (s.output_format) body.output_format = s.output_format;
  if (s.background !== 'auto') body.background = s.background;
  if (s.moderation !== 'auto') body.moderation = s.moderation;
  if (s.model.trim()) body.model = s.model.trim();
  if (s.output_format === 'jpeg' || s.output_format === 'webp') {
    body.output_compression = s.output_compression;
  }
  return body;
}

export function GenerateProvider({ children }: { children: ReactNode }) {
  const [form, setForm] = useState<GenerateForm>(loadImageForm);
  // Every form change (field edits AND history resume) re-persists the whole
  // option set; reference images live in separate state and are never stored.
  useEffect(() => {
    try {
      localStorage.setItem(IMAGE_FORM_KEY, JSON.stringify(form));
    } catch { /* ignore unavailable storage */ }
  }, [form]);
  const [referenceImages, setReferenceImagesState] = useState<File[]>([]);
  // Object URLs live at the app level alongside their Files: created when a
  // file is added, revoked when it is removed — never recreated in an effect
  // (a StrictMode effect replay on remount would revoke fresh URLs before
  // the chip <img> loads, and tab-switch remounts reproduced exactly that).
  const refUrlMapRef = useRef<Map<File, string>>(new Map());
  const [refUrls, setRefUrls] = useState<string[]>([]);
  const [items, setItems] = useState<ImageItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [historyVersion, setHistoryVersion] = useState(0);
  // Spec 47: run the hub image-history reconciliation once per mount.
  const historyCloudSyncedRef = useRef(false);
  const [prefill, setPrefillState] = useState<HistoryEntry | null>(null);
  const [historyUrls, setHistoryUrls] = useState<(string | null)[]>([]);
  const [historyFormat, setHistoryFormat] = useState('png');
  const [previewIndex, setPreviewIndexState] = useState(0);
  // Monotonic token: a resume/restart invalidates in-flight blob loads.
  const previewTokenRef = useRef(0);

  // Boot sync (spec 47): the hub wins; on a successful server snapshot the
  // local cache changed, so bump historyVersion to make the panel re-read it.
  useEffect(() => {
    if (historyCloudSyncedRef.current) return;
    historyCloudSyncedRef.current = true;
    void imageCloudLoad().then((r) => {
      if (r === 'server') setHistoryVersion((v) => v + 1);
    });
  }, []);

  const setPreviewIndex = useCallback((i: number) => {
    setPreviewIndexState(Math.max(0, i));
  }, []);

  const clearHistoryPreview = useCallback(() => {
    previewTokenRef.current += 1;
    setHistoryUrls((old) => {
      old.forEach((u) => { if (u) URL.revokeObjectURL(u); });
      return [];
    });
    setHistoryFormat('png');
  }, []);

  const clearPreview = useCallback(() => {
    clearHistoryPreview();
    setItems([]);
    setError(null);
    setPreviewIndexState(0);
  }, [clearHistoryPreview]);

  const updateForm = useCallback(<K extends keyof GenerateForm>(k: K, v: GenerateForm[K]) => {
    setForm((prev) => ({ ...prev, [k]: v }));
  }, []);

  const setReferenceImages = useCallback((files: File[]) => {
    const map = refUrlMapRef.current;
    for (const f of map.keys()) {
      if (!files.includes(f)) {
        URL.revokeObjectURL(map.get(f) as string);
        map.delete(f);
      }
    }
    for (const f of files) if (!map.has(f)) map.set(f, URL.createObjectURL(f));
    setReferenceImagesState(files);
    setRefUrls(files.map((f) => map.get(f) as string));
  }, []);

  const newGeneration = useCallback(() => {
    clearPreview();
    setForm({ ...GENERATE_DEFAULTS });
    setReferenceImages([]);
  }, [clearPreview, setReferenceImages]);

  const setPrefill = useCallback((entry: HistoryEntry | null) => {
    setPrefillState(entry);
    clearHistoryPreview();
    if (entry) {
      setForm({ ...GENERATE_DEFAULTS, ...entry.params, prompt: entry.prompt });
      setItems([]);
      setReferenceImages([]);
      setError(null);
      setPreviewIndexState(0);
      // Resume loads every image of the entry so n > 1 pages in the
      // preview column. The bytes live in IndexedDB; a stale load (after a
      // newer resume or a fresh generation) is discarded and its URLs
      // revoked via the preview token.
      setHistoryFormat(entry.format);
      const count = entry.imageCount;
      setHistoryUrls(Array.from({ length: count }, () => null));
      const token = previewTokenRef.current;
      void Promise.all(Array.from({ length: count }, (_, i) => loadImageUrl(entry.id, i))).then((all) => {
        if (previewTokenRef.current !== token) {
          all.forEach((u) => { if (u) URL.revokeObjectURL(u); });
          return;
        }
        setHistoryUrls(all);
      });
    }
  }, [clearHistoryPreview, setReferenceImages]);

  const consumePrefill = useCallback(() => setPrefillState(null), []);

  /** SHA-256 hex of a blob's bytes (content-addressed dedupe); falls back
   *  to a size+name signature where WebCrypto is unavailable or the bytes
   *  cannot be read (e.g. jsdom Files, which expose no byte reader). */
  const hashBlob = useCallback(async (blob: Blob): Promise<string> => {
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      try {
        const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
        return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
      } catch {
        /* fall through to the signature below */
      }
    }
    return `sig:${blob.size}:${blob instanceof File ? blob.name : ''}`;
  }, []);

  const addReferences = useCallback(async (newFiles: File[]): Promise<{ added: number; skipped: number }> => {
    const seen = new Set<string>();
    for (const f of referenceImages) seen.add(await hashBlob(f));
    const toAdd: File[] = [];
    let skipped = 0;
    for (const f of newFiles) {
      const sig = await hashBlob(f);
      if (seen.has(sig)) {
        skipped += 1;
        continue;
      }
      seen.add(sig);
      toAdd.push(f);
    }
    if (toAdd.length > 0) setReferenceImages([...referenceImages, ...toAdd]);
    return { added: toAdd.length, skipped };
  }, [referenceImages, hashBlob, setReferenceImages]);

  const addReference = useCallback(async (src: string, format: string, name: string): Promise<'added' | 'duplicate' | 'error'> => {
    try {
      const blob = await (await fetch(src)).blob();
      const res = await addReferences([new File([blob], name, { type: `image/${format}` })]);
      return res.skipped > 0 ? 'duplicate' : 'added';
    } catch (err) {
      console.error('[generate] addReference failed:', err);
      return 'error';
    }
  }, [addReferences]);

  const submit = useCallback(async (token: string) => {
    setBusy(true);
    setError(null);
    setItems([]);
    setStartedAt(Date.now());
    // Fresh run: a resumed history preview must not flash back while busy.
    clearHistoryPreview();
    try {
      const body = buildBody(form);
      let resp;
      if (referenceImages.length > 0) {
        // /api/image/gen — multipart with reference image(s) and form fields.
        const fields: Record<string, unknown> = { ...body };
        if (form.model.trim()) fields.model = form.model.trim();
        resp = await editImage(token, fields, referenceImages);
      } else {
        resp = await generateImage(token, body);
      }
      const final = resp.data ?? [];
      setItems(final);
      // The server persists metadata and every image blob before returning a
      // successful response. Refresh the cache from that authoritative
      // snapshot instead of mirroring the response from the browser.
      const synced = await imageCloudLoad();
      if (synced === 'server') setHistoryVersion((v) => v + 1);
    } catch (err: any) {
      setError(err?.message ?? String(err));
    } finally {
      setBusy(false);
    }
  }, [form, referenceImages, clearHistoryPreview]);

  const previewImages = useMemo<(PreviewImage | null)[]>(() => {
    if (items.length > 0) {
      return items.map((it) => {
        const src = it.b64_json
          ? `data:image/${form.output_format};base64,${it.b64_json}`
          : (it.url ?? '');
        return src ? { src, format: form.output_format, revocable: false } : null;
      });
    }
    return historyUrls.map((u) => (u ? { src: u, format: historyFormat, revocable: true } : null));
  }, [items, form.output_format, historyUrls, historyFormat]);

  const value = useMemo<GenerateContextValue>(() => ({
    form, referenceImages, refUrls, items, busy, error, startedAt, historyVersion, prefill,
    previewImages, previewIndex, setPreviewIndex, addReferences, addReference,
    updateForm, setReferenceImages, setPrefill, consumePrefill, clearPreview, newGeneration, submit,
  }), [form, referenceImages, refUrls, items, busy, error, startedAt, historyVersion, prefill,
       previewImages, previewIndex, setPreviewIndex, addReferences, addReference,
       updateForm, setReferenceImages, setPrefill, consumePrefill, clearPreview, newGeneration, submit]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useGenerate(): GenerateContextValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useGenerate must be used inside <GenerateProvider>');
  return v;
}
