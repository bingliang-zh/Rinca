import { SecretInput } from './components/SecretInput';

// Same element for the build-time HTML, client hydration and Storybook.
export const adminPassword = <SecretInput id="admin-password" label="Password" name="password"
  autoComplete="current-password" required />;
export const mockApiKey = <SecretInput id="cKey" label="API key" placeholder="bk-…" />;
