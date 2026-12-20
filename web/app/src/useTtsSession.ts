import { useCallback, useEffect, useRef, useState } from 'react';
import { prepareTtsAudio, type TtsAudioDescriptor } from './ttsAudio';
import type { SpeechEngine } from './speechForm';

export interface TtsPreviewDetails {
  engine: SpeechEngine;
  model: string;
  voice: string;
  format: string;
  locale: string;
}
export interface TtsPreviewSource {
  blob: Blob;
  audio: TtsAudioDescriptor;
  name: string;
  input: string;
  details: TtsPreviewDetails;
}
interface TtsPreview {
  url: string;
  name: string;
  input: string;
  details: TtsPreviewDetails;
}
type Operation = 'generate' | 'resume';

/** Sole owner of request identity and preview object URLs. */
export function useTtsSession(token: string) {
  const current = useRef<AbortController | null>(null);
  const objectUrl = useRef('');
  const [preview, setPreview] = useState<TtsPreview | null>(null);
  const [operation, setOperation] = useState<Operation | null>(null);
  const [error, setError] = useState('');

  const releaseUrl = useCallback(() => {
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
    objectUrl.current = '';
  }, []);
  const invalidate = useCallback(() => {
    current.current?.abort();
    current.current = null;
  }, []);
  const reset = useCallback(() => {
    invalidate();
    releaseUrl();
    setPreview(null);
    setOperation(null);
    setError('');
  }, [invalidate, releaseUrl]);

  useEffect(() => {
    reset();
    return () => { invalidate(); releaseUrl(); };
  }, [token, reset, invalidate, releaseUrl]);

  const run = useCallback(async (
    mode: Operation,
    task: (signal: AbortSignal) => Promise<TtsPreviewSource>,
    callbacks: { onSuccess?: () => void; errorMessage?: string } = {},
  ): Promise<void> => {
    invalidate();
    const controller = new AbortController();
    current.current = controller;
    setOperation(mode);
    setError('');
    if (mode === 'resume') { releaseUrl(); setPreview(null); }
    const active = () => current.current === controller && !controller.signal.aborted;
    try {
      const source = await task(controller.signal);
      if (!active()) return;
      const audio = await prepareTtsAudio(source.blob, source.audio);
      if (!active()) return;
      const url = URL.createObjectURL(audio.blob);
      releaseUrl();
      objectUrl.current = url;
      setPreview({ url, name: `${source.name}.${audio.extension}`, input: source.input, details: { ...source.details } });
      callbacks.onSuccess?.();
    } catch (failure) {
      if (active()) setError(callbacks.errorMessage ?? (failure instanceof Error ? failure.message : String(failure)));
    } finally {
      if (active()) {
        current.current = null;
        setOperation(null);
      }
    }
  }, [invalidate, releaseUrl]);
  const clearError = useCallback(() => setError(''), []);

  return { preview, busy: operation !== null, operation, error, run, reset, clearError };
}
