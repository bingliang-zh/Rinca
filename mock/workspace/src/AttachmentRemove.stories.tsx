import { AttachmentRemove } from '../../../web/shared/src/components/SquareControls';
import { expect, within } from 'storybook/test';
import { captureInRunner } from './acceptance';

export default { title: 'Shared Components/Attachment Remove' };

function Preview({ workspace }: { workspace: boolean }) {
  return <main style={{ padding: 20 }}><div className={workspace ? 'ws' : undefined}
    style={{ position: 'relative', width: 80, height: 80, overflow: 'visible', background: '#556677' }}>
    <AttachmentRemove aria-label="Remove attachment" onClick={event => event.currentTarget.setAttribute('data-removed', 'true')}>×</AttachmentRemove>
  </div></main>;
}
function story(workspace: boolean) {
  return { render: () => <Preview workspace={workspace} /> };
}
const verify = (snapshot: string) => async ({ canvasElement }: { canvasElement: HTMLElement }) => {
  await expect(within(canvasElement).getByRole('button', { name: 'Remove attachment' })).toBeEnabled();
  await captureInRunner('main', snapshot);
};
export const App = { ...story(false), tags: ['test'], play: verify('attachment-remove-app') };
export const Workspace = { ...story(true), tags: ['test'], play: verify('attachment-remove-workspace') };
