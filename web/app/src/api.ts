// API base. In dev (Vite), `/api` is proxied to localhost:4000.
// In prod (served from ai-proxy-hub/public/app), same-origin.
import type {
  ComfyUIModel,
  ComfyUIModelDownload,
} from '@hub/shared';
export type {
  ComfyUIModel,
  ComfyUIModelDownload,
  ComfyUIModelDownloadStatus,
} from '@hub/shared';
export const API_BASE = '';

export interface ImageItem {
  b64_json?: string;
  url?: string;
  revised_prompt?: string;
}

export interface ImageResponse {
  data?: ImageItem[];
  error?: { message?: string };
}

export interface SseEvent {
  event: string;
  data: any;
}

const TOKEN_KEY = 'ai-proxy-hub.api_key';
const LEGACY_TOKEN_KEY = 'imagegen.api_key';

export function loadToken(): string | null {
  // Allow ?key=... bootstrap
  const url = new URL(typeof window === 'undefined' ? 'http://localhost/' : window.location.href);
  const fromUrl = url.searchParams.get('key');
  if (fromUrl) {
    localStorage.setItem(TOKEN_KEY, fromUrl);
    url.searchParams.delete('key');
    window.history.replaceState({}, '', url.toString());
    return fromUrl;
  }
  const stored = localStorage.getItem(TOKEN_KEY);
  if (stored) return stored;
  const legacy = localStorage.getItem(LEGACY_TOKEN_KEY);
  if (legacy) {
    localStorage.setItem(TOKEN_KEY, legacy);
    localStorage.removeItem(LEGACY_TOKEN_KEY);
    return legacy;
  }
  return null;
}

export function saveToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token.trim());
}

export function clearToken(): void {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(LEGACY_TOKEN_KEY);
}

export type TokenProbeResult = 'ok' | 'invalid' | 'error';

/**
 * Lightweight authenticated probe used to detect a stored token that no
 * longer exists on the server (e.g. after a data refresh wiped the key).
 * `/api/image/config` is a cheap in-memory GET that rejects unknown keys with 401.
 */
export async function probeToken(token: string): Promise<TokenProbeResult> {
  try {
    const resp = await fetch(`${API_BASE}/api/image/config`, { headers: authHeaders(token), cache: 'no-store' });
    if (resp.status === 401) return 'invalid';
    return resp.ok ? 'ok' : 'error';
  } catch {
    return 'error';
  }
}

export function authHeaders(token: string): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export async function generateImage(
  token: string,
  body: Record<string, unknown>,
): Promise<ImageResponse> {
  const form = new FormData();
  for (const [key, value] of Object.entries(body)) {
    if (value != null) form.append(key, String(value));
  }
  const resp = await fetch(`${API_BASE}/api/image/gen`, {
    method: 'POST',
    headers: authHeaders(token),
    body: form,
  });
  const text = await resp.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!resp.ok) throw new Error(json?.message ?? json?.error?.message ?? text);
  return json;
}

export interface SpeechRequest {
  model: string;
  input: string;
  voice: string;
  instructions?: string;
  speed: number;
  response_format: string;
}

export async function generateSpeech(
  token: string,
  body: SpeechRequest,
  onHistoryId?: (id: string | null) => void,
  signal?: AbortSignal,
): Promise<Blob> {
  const response = await fetch(`${API_BASE}/api/tts/foundry`, {
    method: 'POST',
    headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
    signal,
  });
  if (!response.ok) {
    const text = await response.text();
    let json: any;
    try { json = JSON.parse(text); } catch { json = { raw: text }; }
    const detail = json?.message ?? json?.error?.message ?? json?.error ?? text;
    throw new Error(typeof detail === 'string' && detail.trim() ? detail : `Speech request failed: ${response.status}`);
  }
  onHistoryId?.(response.headers.get('X-TTS-History-Id'));
  return response.blob();
}

export interface BreezeSpeechRequest {
  text: string;
  instruction: string;
  cfg_scale: number;
  seed: number;
}

export async function generateBreezeSpeech(
  token: string,
  body: BreezeSpeechRequest,
  onHistoryId?: (id: string | null) => void,
  signal?: AbortSignal,
): Promise<Blob> {
  const form = new FormData();
  for (const [key, value] of Object.entries(body)) form.append(key, String(value));
  const response = await fetch(`${API_BASE}/api/tts/breeze`, {
    method: 'POST', headers: authHeaders(token), body: form, cache: 'no-store', signal,
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(typeof data?.message === 'string' ? data.message : `Breeze TTS request failed: ${response.status}`);
  }
  onHistoryId?.(response.headers.get('X-TTS-History-Id'));
  return response.blob();
}

export interface AzureSpeechRequest {
  input: string;
  voice: string;
  locale: string;
  style?: string;
  speed: number;
  pitch: number;
  volume: number;
  output_format: 'mp3' | 'wav' | 'pcm';
}

export async function generateAzureSpeech(
  token: string,
  body: AzureSpeechRequest,
  path = '/api/tts/azure-speech',
  onHistoryId?: (id: string | null) => void,
  signal?: AbortSignal,
): Promise<Blob> {
  const response = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
    signal,
  });
  if (!response.ok) {
    const text = await response.text();
    let json: any;
    try { json = JSON.parse(text); } catch { json = { raw: text }; }
    const detail = json?.message ?? json?.error?.message ?? json?.error ?? text;
    throw new Error(typeof detail === 'string' && detail.trim()
      ? detail
      : `Azure AI Speech request failed: ${response.status}`);
  }
  onHistoryId?.(response.headers.get('X-TTS-History-Id'));
  return response.blob();
}

/**
 * Edit one or more reference images. The `model` field is a deployment id
 * (e.g. gpt-image-1.5); the server uses it for routing.
 */
export async function editImage(
  token: string,
  fields: Record<string, unknown>,
  images: File[],
): Promise<ImageResponse> {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    fd.append(k, String(v));
  }
  for (const image of images) fd.append('image', image);
  const resp = await fetch(`${API_BASE}/api/image/gen`, {
    method: 'POST',
    headers: authHeaders(token),
    body: fd,
  });
  const text = await resp.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!resp.ok) throw new Error(json?.message ?? json?.error?.message ?? text);
  return json;
}

async function comfyuiJson<T>(token: string, path: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      ...authHeaders(token),
      ...(init?.headers ?? {}),
    },
  });
  const text = await resp.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!resp.ok) {
    const detail = json?.message ?? json?.error?.message ?? json?.error;
    if (typeof detail === 'string' && detail.trim()) throw new Error(detail);
    throw new Error(formatComfyUIHttpError(text, resp.status));
  }
  return json as T;
}

export function formatComfyUIHttpError(body: string, status: number): string {
  const trimmed = body.trim();
  if (/^<!doctype\s+html|^<html[\s>]/i.test(trimmed)) {
    const title = trimmed.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.replace(/\s+/g, ' ').trim();
    return title ? `${title} (HTTP ${status})` : `ComfyUI request failed (HTTP ${status})`;
  }
  return trimmed || `ComfyUI request failed (HTTP ${status})`;
}

export async function createComfyUINativeSession(token: string, path = '/api/comfyui/native/session'): Promise<string> {
  const response = await comfyuiJson<{ path?: string }>(token, path, { method: 'POST' });
  if (typeof response.path !== 'string' || !response.path.startsWith('/comfyui')) {
    throw new Error('ComfyUI native workspace returned an invalid path');
  }
  return response.path;
}

export async function listComfyUIModels(token: string): Promise<ComfyUIModel[]> {
  const response = await comfyuiJson<{ models?: ComfyUIModel[] }>(token, '/api/comfyui/models');
  return Array.isArray(response.models) ? response.models : [];
}

export async function downloadComfyUIModel(
  token: string,
  body: { category: string; filename: string; url: string },
): Promise<ComfyUIModelDownload> {
  return comfyuiJson<ComfyUIModelDownload>(token, '/api/comfyui/models/download', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export async function getComfyUIModelDownload(
  token: string,
  jobId: string,
): Promise<ComfyUIModelDownload> {
  return comfyuiJson<ComfyUIModelDownload>(
    token,
    `/api/comfyui/models/download/${encodeURIComponent(jobId)}`,
  );
}

export async function listComfyUIModelDownloads(token: string): Promise<ComfyUIModelDownload[]> {
  const response = await comfyuiJson<{ downloads?: ComfyUIModelDownload[] }>(
    token,
    '/api/comfyui/models/downloads',
  );
  return Array.isArray(response.downloads) ? response.downloads : [];
}

export async function cancelComfyUIModelDownload(token: string, jobId: string): Promise<ComfyUIModelDownload> {
  return comfyuiJson<ComfyUIModelDownload>(
    token,
    `/api/comfyui/models/download/${encodeURIComponent(jobId)}/cancel`,
    { method: 'POST' },
  );
}

export async function deleteComfyUIModel(
  token: string,
  body: { category: string; filename: string },
): Promise<void> {
  await comfyuiJson(token, '/api/comfyui/models/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
