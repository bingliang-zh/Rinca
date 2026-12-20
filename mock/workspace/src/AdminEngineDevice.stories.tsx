import { useEffect, useState } from 'react';
import { userEvent, waitFor, within } from 'storybook/test';
import { TooltipLayer } from '../../../web/shared/src/components/TooltipLayer';
import { InferenceDeviceCard } from '../../../web/admin/src/components/InferenceDeviceCard';
import { EngineEnrollDialog } from '../../../web/admin/src/components/EngineEnrollDialog';
import hardwareStyles from '../../../web/admin/src/pages/HardwareMonitor.module.css';
import '../../../web/admin/src/index.module.css';
import { captureInRunner } from './acceptance';
import { completeMockEnrollment, deviceControl, deviceTarget, MockAdminEngineDevice } from './adminEngineDeviceFixture';

export default { title: 'Admin/Engine Device' };

function CardPreview() {
  const [now, setNow] = useState(Date.now);
  const [mode, setMode] = useState('strata');
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, []);
  return <main className={hardwareStyles.root}>
    <div data-hardware-shot="device-card" style={{ padding: 24, maxWidth: 400 }}>
      <InferenceDeviceCard target={deviceTarget(now)} controlStatus={deviceControl(mode)} controlEnabled
        onSetMode={async next => setMode(next)} />
    </div>
    <TooltipLayer />
  </main>;
}

export const DeviceCard = {
  render: () => <CardPreview />,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    const hybrid = canvas.getByRole('button', { name: 'Hybrid' });
    await userEvent.click(hybrid);
    const dialog = await within(document.body).findByRole('dialog');
    await userEvent.unhover(hybrid);
    await captureInRunner(dialog, 'hardware-switch-confirmation');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm switch' }));
    await waitFor(() => {
      if (hybrid.getAttribute('aria-pressed') !== 'true') throw new Error('Waiting for mode switch');
    });
    hybrid.blur();
    await userEvent.unhover(hybrid);
    await captureInRunner('[data-hardware-shot="device-card"]', 'inference-device-card');
  },
};

export const EnrolledDeviceControl = {
  render: () => {
    const id = 'engine-ef68f7cb-de2f-4020-9289-f572769ed79b';
    const target = { ...deviceTarget(), id };
    const control = { ...deviceControl('strata'), targetId: id, modes: [
      { id: 'basalt-comfyui', label: 'Hybrid', compactLabel: 'Hybrid' },
      { id: 'basalt', label: 'Basalt', compactLabel: 'Basalt' },
      { id: 'tensorfold', label: 'TensorFold', compactLabel: 'TensorFold' },
      { id: 'strata', label: 'Strata', compactLabel: 'Strata' },
    ] };
    return <main className={hardwareStyles.root}><div data-hardware-shot="enrolled-control" style={{ padding: 24, maxWidth: 500 }}>
      <InferenceDeviceCard target={target} controlStatus={control} controlEnabled onSetMode={async () => undefined} />
    </div><TooltipLayer /></main>;
  },
  tags: ['test'],
  play: async () => { await captureInRunner('[data-hardware-shot="enrolled-control"]', 'enrolled-device-control'); },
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
    await dialog.findByText('No enrollments yet.');
    await waitFor(() => {
      if (dialog.queryByRole('button', { name: 'Copy command' })) throw new Error('Waiting for token revocation');
    });
    await captureEnrollment(canvas, '05-device-unenrolled');
  },
};

// Mode control is a scope bit (spec 63): granting needs a live control-capable
// frame connection, and the dialog reflects the toggled state, not a command.
function ControlScopePreview() {
  const [granted, setGranted] = useState(false);
  return <EngineEnrollDialog open enabled onClose={() => undefined} onCreateToken={() => undefined}
    onUnenroll={() => undefined} onToggleControl={(_id, enabled) => setGranted(enabled)}
    enrollments={[{ id: 'rebecca', name: 'Rebecca', profile: 'rebecca', status: 'enrolled',
      createdAt: Date.UTC(2026, 11, 12, 12), controlEnabled: granted }]} />;
}

export const ToggleControlScope = {
  render: () => <ControlScopePreview />,
  tags: ['test'],
  play: async () => {
    const dialog = await within(document.body).findByRole('dialog', { name: 'Engine enrollment' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Grant mode control' }));
    await within(dialog).findByRole('button', { name: 'Revoke mode control' });
    await captureInRunner(dialog, 'toggle-control-scope');
  },
};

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
