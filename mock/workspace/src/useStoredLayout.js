import { useEffect, useRef, useState } from 'react';
import { getJSON, putJSON } from './api.js';

// One in-flight write per store; newer edits cannot be overtaken by older saves.
export default function useStoredLayout(url, decode, encode = value => value) {
  const [value, setValue] = useState(null);
  const [error, setError] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const saved = useRef(null);
  const queue = useRef(Promise.resolve());
  const codecs = useRef({ decode, encode });
  codecs.current = { decode, encode };
  useEffect(() => {
    if (value !== null) return;
    const controller = new AbortController();
    getJSON(url, controller.signal).then(raw => {
      if (controller.signal.aborted) return;
      saved.current = JSON.stringify(raw);
      setValue(codecs.current.decode(raw));
      setError(null);
    }).catch(error => {
      if (!controller.signal.aborted) setError(`Could not load layout: ${error.message}`);
    });
    return () => controller.abort();
  }, [url, attempt, value]);
  useEffect(() => {
    if (value === null) return;
    const body = codecs.current.encode(value);
    const serialized = JSON.stringify(body);
    if (serialized === saved.current) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      queue.current = queue.current.catch(() => {}).then(async () => {
        if (cancelled) return;
        try {
          await putJSON(url, body);
          saved.current = serialized;
          setError(null);
        } catch (error) {
          setError(`Layout not saved: ${error.message}`);
        }
      });
    }, 300);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [url, value, attempt]);
  return { value, setValue, error, retry: () => setAttempt(n => n + 1) };
}
