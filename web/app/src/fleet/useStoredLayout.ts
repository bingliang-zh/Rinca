import { useEffect, useRef, useState } from 'react';
import { getJSON, putJSON } from './api';

// One in-flight write per store; newer edits cannot be overtaken by older saves.
export default function useStoredLayout<T>(
  url: string,
  decode: (raw: unknown) => T,
  encode: (value: T) => unknown = value => value,
) {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState<{ message: string; status?: number } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const saved = useRef<string | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const pending = useRef(0);
  const desired = useRef<string | null>(null);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (pending.current || (desired.current !== null && desired.current !== saved.current)) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);
  const codecs = useRef({ decode, encode });
  codecs.current = { decode, encode };
  useEffect(() => {
    if (value !== null) return;
    const controller = new AbortController();
    getJSON(url, controller.signal).then((raw: unknown) => {
      if (controller.signal.aborted) return;
      saved.current = JSON.stringify(raw);
      setValue(codecs.current.decode(raw));
      setError(null);
    }).catch((error: Error) => {
      if (!controller.signal.aborted) setError({ message: `Could not load layout: ${error.message}` });
    });
    return () => controller.abort();
  }, [url, attempt, value]);
  useEffect(() => {
    if (value === null) return;
    const body = codecs.current.encode(value);
    const serialized = JSON.stringify(body);
    desired.current = serialized;
    if (serialized === saved.current && pending.current === 0) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      pending.current += 1;
      queue.current = queue.current.catch(() => {}).then(async () => {
        try {
          if (cancelled) return;
          await putJSON(url, body);
          saved.current = serialized;
          setError(null);
        } catch (error) {
          setError({ message: `Layout not saved: ${(error as Error).message}`, status: (error as { status?: number }).status });
        } finally {
          pending.current -= 1;
        }
      });
    }, 300);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [url, value, attempt]);
  return { value, setValue, error: error?.message ?? null, errorStatus: error?.status, retry: () => setAttempt(n => n + 1) };
}
