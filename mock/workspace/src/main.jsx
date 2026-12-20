import { createRoot } from 'react-dom/client';
import App from './App';
import LayoutGallery from './LayoutHub.jsx';
import { ThemeProvider } from './Theme.jsx';
import styles from './styles.module.css';

createRoot(document.getElementById('root')).render(
  <div className={styles.root}>
    <ThemeProvider>{location.pathname.endsWith('/__layouts') ? <LayoutGallery /> : <App />}</ThemeProvider>
  </div>,
);
