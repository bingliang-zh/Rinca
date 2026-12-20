import styles from './gallery.module.css';
import { useState } from 'react';
import ResponsiveGallery from './LayoutGallery.jsx';
import SplitGallery, { SplitPreview } from './SplitGallery.jsx';

export default function LayoutHub() {
  const [dimension, setDimension] = useState(new URLSearchParams(location.search).get('dimension') || 'responsive');
  return <div className="layout-hub">
    <nav aria-label="Review dimension">{['split', 'responsive', 'integration'].map(value =>
      <button key={value} aria-pressed={value === dimension} onClick={() => setDimension(value)}>{value}</button>)}</nav>
    {dimension === 'split' ? <SplitGallery /> : dimension === 'responsive' ? <ResponsiveGallery />
      : <main className={`${styles.root} layout-gallery`}><div className="gallery-row"><SplitPreview scene="integration" width={900} height={480} /></div></main>}
  </div>;
}
