import styles from './MarqueeText.module.css';
import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';

/** Scroll only the hidden distance, pausing five seconds at either end. */
export default function MarqueeText({ text, className = '' }: { text: string; className?: string }) {
  const ref = useRef<HTMLSpanElement | null>(null), content = useRef<HTMLSpanElement | null>(null);
  const [distance, setDistance] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current, measured = content.current;
    if (!element || !measured) return;
    const update = () => setDistance(Math.max(0, measured.scrollWidth - element.clientWidth));
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(element); observer.observe(measured);
    return () => observer.disconnect();
  }, [text]);
  const travel = Math.max(1, distance / 15), duration = travel + 10;
  return <span ref={ref} className={`${styles.root} ${className}`.trim()} data-marquee data-scroll={distance > 0 || undefined}
    style={{ '--marquee-offset': `-${distance}px`, '--marquee-duration': `${duration}s`,
      '--marquee-hold': `${500 / duration}%`, '--marquee-end': `${100 - 500 / duration}%` } as CSSProperties}>
    <span className={styles.track} data-marquee-track ref={content}>{text}</span>
  </span>;
}
