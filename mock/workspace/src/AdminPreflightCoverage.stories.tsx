import { useState } from 'react';
import { within } from 'storybook/test';
import { captureInRunner } from './acceptance';
import { PreflightCoverageDialog, DEFAULT_PREFLIGHT_PROFILES } from '../../../web/admin/src/components/PreflightCoverageDialog';
import '../../../web/admin/src/index.module.css';

export default { title: 'Admin/Service Preflight Coverage' };
const providers = [
  { id: 'self-host', name: 'Self host', catalogModelCount: 2 },
  { id: 'azure', name: 'Azure', catalogModelCount: 3 },
  { id: 'copilot', name: 'Copilot', catalogModelCount: 0 },
  { id: 'deepseek', name: 'DeepSeek', catalogModelCount: 2 },
  { id: 'openai-codex', name: 'OpenAI', catalogModelCount: 8 },
].map(provider => ({ ...provider, configured: !!provider.catalogModelCount, available: !!provider.catalogModelCount }));

function Preview() {
  const [open, setOpen] = useState(true);
  const [profiles, setProfiles] = useState(DEFAULT_PREFLIGHT_PROFILES);
  return <PreflightCoverageDialog open={open} providers={providers} profiles={profiles} loading={false}
    onChange={(provider, profile) => setProfiles(current => ({ ...current, [provider]: profile }))}
    onClose={() => setOpen(false)} onStart={() => setOpen(false)} />;
}

export const WithGemini = {
  render: () => <PreflightCoverageDialog open
    providers={[...providers, { id: 'gemini', name: 'Gemini', catalogModelCount: 3, configured: true, available: true }]}
    profiles={DEFAULT_PREFLIGHT_PROFILES} loading={false}
    onChange={() => undefined} onClose={() => undefined} onStart={() => undefined} />,
  tags: ['!test'],
};

export const ProviderProfiles = {
  render: () => <Preview />,
  tags: ['test'],
  play: async () => {
    const dialog = await within(document.body).findByRole('dialog', { name: 'Service preflight coverage' });
    (document.activeElement as HTMLElement | null)?.blur();
    await captureInRunner(dialog, 'provider-profiles');
  },
};
