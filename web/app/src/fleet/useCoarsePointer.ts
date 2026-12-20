import { useEffect, useState } from 'react';

/* A coarse pointer is the closest proxy for "no hardware arrow keys":
   phones and tablets. A desktop with a touchscreen still reports a fine
   pointer, which is the right bias — the keyboard is there. Stories can
   force the answer with window.__fleetCoarsePointer because jsdom has no
   matchMedia and a story cannot remount a pane mid-play. */
function read(): boolean {
  const forced = (globalThis as { __fleetCoarsePointer?: unknown }).__fleetCoarsePointer;
  if (typeof forced === 'boolean') return forced;
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(pointer: coarse)').matches;
}

export default function useCoarsePointer(): boolean {
  const [coarse, setCoarse] = useState(read);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(pointer: coarse)');
    const update = () => setCoarse(read());
    query.addEventListener?.('change', update);
    return () => query.removeEventListener?.('change', update);
  }, []);
  return coarse;
}
