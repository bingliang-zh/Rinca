import styles from './ApiKeyNameVisibilitySwitch.module.css';
function EyeIcon({ closed = false }: { closed?: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M2.5 12s3.4-5.3 9.5-5.3S21.5 12 21.5 12s-3.4 5.3-9.5 5.3S2.5 12 2.5 12Z" />
      <circle cx="12" cy="12" r="2.6" />
      {closed && <path d="m4 4 16 16" />}
    </svg>
  );
}

export function ApiKeyNameVisibilitySwitch({
  showKeyNames,
  onChange,
}: {
  showKeyNames: boolean;
  onChange: () => void;
}) {
  return (
    <button
      type="button"
      className={styles.toggle}
      role="switch"
      aria-checked={showKeyNames}
      aria-label="Show API key names"
      data-tooltip={showKeyNames ? 'API key names visible' : 'API key names hidden'}
      onClick={onChange}
    >
      {showKeyNames ? <EyeIcon /> : <EyeIcon closed />}
    </button>
  );
}
