import { useEffect, useRef, useState } from 'react';
import { Button } from '@hub/shared';
import { useT } from '../i18n/i18n';

export type LoadPiImage = (id: string, signal: AbortSignal) => Promise<Blob>;

export default function PiImagePreview({ id, load }: { id: string; load: LoadPiImage }) {
  const t = useT();
  const placeholder = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ load: LoadPiImage; attempt: number; url: string | null }>();
  const current = result?.load === load && result.attempt === attempt ? result : undefined;

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') { setVisible(true); return; }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { observer.disconnect(); setVisible(true); }
    });
    if (placeholder.current) observer.observe(placeholder.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    let url: string | undefined;
    void load(id, controller.signal).then(blob => {
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setResult({ load, attempt, url });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ load, attempt, url: null });
    });
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [id, load, attempt, visible]);

  return <div ref={placeholder} data-pi-image>
    {current?.url ? <a href={current.url} target="_blank" rel="noopener noreferrer">
      <img className="chat-message-image" src={current.url} alt={t('fleet.pi_image_preview')} decoding="async"
        onError={() => setResult({ load, attempt, url: null })} />
    </a> : current ? <>
      <span>{t('fleet.pi_image_unavailable')} </span>
      <Button type="button" variant="outline" size="sm" onClick={() => setAttempt(value => value + 1)}>{t('fleet.retry')}</Button>
    </> : <span>{t('common.loading')}</span>}
  </div>;
}
