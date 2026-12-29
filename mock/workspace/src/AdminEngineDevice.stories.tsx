import { userEvent, waitFor, within } from 'storybook/test';
import { TooltipLayer } from '../../../web/shared/src/components/TooltipLayer';
import { InferenceDeviceCard } from '../../../web/admin/src/components/InferenceDeviceCard';
import hardwareStyles from '../../../web/admin/src/pages/HardwareMonitor.module.css';
import '../../../web/admin/src/index.module.css';
import { captureInRunner } from './acceptance';
import { completeMockEnrollment, deviceTarget, MockAdminEngineDevice } from './adminEngineDeviceFixture';

export default { title: 'Admin/Engine Device' };

export const NoServiceConfig = {
  render: () => <main className={hardwareStyles.root}>
    <div data-hardware-shot="no-service-config" style={{ padding: 24, maxWidth: 400 }}>
      <InferenceDeviceCard target={deviceTarget()} />
    </div>
    <TooltipLayer />
  </main>,
  tags: ['test'],
  play: async () => { await captureInRunner('[data-hardware-shot="no-service-config"]', 'inference-without-controls'); },
};

// Mask only the textarea: the button, field border and layout remain in the comparison.
const commandMask = ['[data-engine-command] textarea'];

async function captureEnrollment(canvas: ReturnType<typeof within>, name: string, mask: string[] = []) {
  // The hardware poll can remount the countdown during any screenshot.
  // Preserve the track; the live progress arc isn't part of enrollment.
  const stableDisc = document.createElement('style');
  stableDisc.textContent = '[aria-label$="refresh hardware telemetry now"] circle:last-child { visibility: hidden; }';
  document.head.append(stableDisc);
  try {
    await canvas.findByRole('button', { name: /refresh hardware telemetry now/ });
    await captureInRunner(document.body, name, false, mask);
  } finally { stableDisc.remove(); }
}

export const EngineEnrollment = {
  render: () => <MockAdminEngineDevice />,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole('article', { name: 'Rebecca device' });
    await canvas.findByText('AUTH OFF · LAN ONLY');
    const enroll = canvas.getByRole('button', { name: 'Engine enrollment' });
    await captureEnrollment(canvas, '01-hardware-panel');

    await userEvent.click(enroll);
    const dialog = within(await within(document.body).findByRole('dialog', { name: 'Engine enrollment' }));
    const create = dialog.getByRole<HTMLButtonElement>('button', { name: 'Create enrollment token' });
    await waitFor(() => { if (create.disabled) throw new Error('Waiting for enrollment status'); });
    await captureEnrollment(canvas, '02-create-token');

    await userEvent.click(create);
    await dialog.findByRole('button', { name: 'Copy command' });
    await dialog.findByText('Pending');
    await captureEnrollment(canvas, '03-command-issued', commandMask);

    completeMockEnrollment();
    await dialog.findByText('Lab Spark');
    const unenroll = dialog.getByRole('button', { name: 'Unenroll' });
    await captureEnrollment(canvas, '04-device-enrolled', commandMask);

    await userEvent.click(unenroll);
    const confirmDialog = within(await within(document.body).findByRole('dialog', { name: 'Unenroll device?' }));
    await userEvent.click(confirmDialog.getByRole('button', { name: 'Unenroll' }));
    await dialog.findByText('No enrollments yet.');
    await waitFor(() => {
      if (dialog.queryByRole('button', { name: 'Copy command' })) throw new Error('Waiting for token revocation');
    });
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    await captureEnrollment(canvas, '05-device-unenrolled');
  },
};

// Mode control grants moved out of the enrollment dialog (6d6bebcf): the
// dialog is tokens and the device list only.

// Interactive preview of a signed-in Hub Admin. The engine device dials the
// Hub on its own, so this dialog does not ask for a Fleet or inference API key.
export const AuthenticatedEngineEnrollment = {
  render: () => <MockAdminEngineDevice authenticated />,
  tags: ['!test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole('button', { name: 'Engine enrollment' }));
    const dialog = within(await within(document.body).findByRole('dialog', { name: 'Engine enrollment' }));
    await userEvent.click(await dialog.findByRole('button', { name: 'Create enrollment token' }));
    await dialog.findByRole('button', { name: 'Copy command' });
  },
};
