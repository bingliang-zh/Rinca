import { expect, within } from 'storybook/test';
import { captureInRunner } from './acceptance';
import { PageBody } from '../../../web/shared/src/components/PageBody';
import '../../../web/shared/src/styles.module.css';

export default { title: 'Shared Components/Page Body' };

const frame = { height: 280, maxWidth: 640, border: '1px solid var(--border)', display: 'flex', flexDirection: 'column' as const };
const section = { padding: 16, background: 'var(--panel-hi)', border: '1px solid var(--border)' };

export const PaddedContentScrollsWithinPage = {
  render: () => <main style={{ padding: 16 }}>
    <div className="content" style={frame}>
      <PageBody isDocument={false} aria-label="Settings content">
        <section style={section}><h3>Profile</h3><p>Manage your account details.</p></section>
        <section style={section}><h3>Appearance</h3><p>Choose how the application looks.</p></section>
        <section style={section}><h3>Notifications</h3><p>Manage your notification preferences.</p></section>
      </PageBody>
    </div>
  </main>,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const body = within(canvasElement).getByLabelText('Settings content');
    await expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
    await expect(getComputedStyle(body).paddingTop).toBe('16px');
    body.scrollTop = body.scrollHeight;
    await expect(body.scrollTop).toBeGreaterThan(0);
    await expect(within(body).getByText('Notifications')).toBeVisible();
    await captureInRunner('[aria-label="Settings content"]', 'page-body-scrollable-content');
  },
};

export const WorkspaceCanvasFillsAvailableSpace = {
  render: () => <main style={{ padding: 16 }}>
    <div className="content" style={frame}>
      <PageBody isDocument={false} variant="canvas" aria-label="Workspace canvas">
        <div style={{ display: 'flex', flex: 1, minHeight: 0, background: 'var(--panel)' }}>
          <aside style={{ width: 150, padding: 16, background: 'var(--panel-hi)', borderRight: '1px solid var(--border)' }}>Sessions</aside>
          <section style={{ flex: 1, padding: 16 }}>Select a session</section>
        </div>
      </PageBody>
    </div>
  </main>,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const body = within(canvasElement).getByLabelText('Workspace canvas');
    const workspace = within(body).getByText('Sessions').parentElement!;
    await expect(getComputedStyle(body).padding).toBe('0px');
    await expect(getComputedStyle(body).overflowY).toBe('hidden');
    await expect(Math.abs(workspace.getBoundingClientRect().height - body.clientHeight)).toBeLessThan(1);
    await captureInRunner('[aria-label="Workspace canvas"]', 'page-body-filling-canvas');
  },
};
