import { useEffect, useState } from 'react';
import { userEvent, waitFor, within } from 'storybook/test';
import { TooltipLayer } from '../../../web/shared/src/components/TooltipLayer';
import { InferenceDeviceCard } from '../../../web/admin/src/components/InferenceDeviceCard';
import { CompatOnboardDialog } from '../../../web/admin/src/components/CompatOnboardDialog';
import hardwareStyles from '../../../web/admin/src/pages/HardwareMonitor.module.css';
import '../../../web/admin/src/index.module.css';
import { captureInRunner } from './acceptance';
import { completeMockEnrollment, deviceControl, deviceTarget, MockAdminDeviceCompat } from './adminDeviceCompatFixture';

export default { title: 'Admin/Device Compat' };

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

export const OnboardedDeviceControl = {
  render: () => {
    const id = 'compat-ef68f7cb-de2f-4020-9289-f572769ed79b';
    const target = { ...deviceTarget(), id };
    const control = { ...deviceControl('strata'), targetId: id, modes: [
      { id: 'basalt-comfyui', label: 'Hybrid', compactLabel: 'Hybrid' },
      { id: 'basalt', label: 'Basalt', compactLabel: 'Basalt' },
      { id: 'tensorfold', label: 'TensorFold', compactLabel: 'TensorFold' },
      { id: 'strata', label: 'Strata', compactLabel: 'Strata' },
    ] };
    return <main className={hardwareStyles.root}><div data-hardware-shot="onboarded-control" style={{ padding: 24, maxWidth: 500 }}>
      <InferenceDeviceCard target={target} controlStatus={control} controlEnabled onSetMode={async () => undefined} />
    </div><TooltipLayer /></main>;
  },
  tags: ['test'],
  play: async () => { await captureInRunner('[data-hardware-shot="onboarded-control"]', 'onboarded-device-control'); },
};

// Mask only the textarea: the button, field border and layout remain in the comparison.
const commandMask = ['[data-compat-command] textarea'];

async function captureOnboarding(canvas: ReturnType<typeof within>, name: string, mask: string[] = []) {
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

export const DeviceOnboarding = {
  render: () => <MockAdminDeviceCompat />,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole('article', { name: 'Rebecca device' });
    await canvas.findByText('AUTH OFF · LAN ONLY');
    const onboarding = canvas.getByRole('button', { name: 'Device onboarding' });
    await captureOnboarding(canvas, '01-hardware-panel');

    await userEvent.click(onboarding);
    const dialog = within(await within(document.body).findByRole('dialog', { name: 'Device onboarding' }));
    const create = dialog.getByRole<HTMLButtonElement>('button', { name: 'Create token' });
    await waitFor(() => { if (create.disabled) throw new Error('Waiting for enrollment status'); });
    await captureOnboarding(canvas, '02-create-token');

    await userEvent.click(create);
    await dialog.findByRole('button', { name: 'Copy command' });
    await dialog.findByText('Pending');
    await captureOnboarding(canvas, '03-command-issued', commandMask);

    completeMockEnrollment();
    await dialog.findByText('Lab Spark');
    const unenroll = dialog.getByRole('button', { name: 'Unenroll' });
    await captureOnboarding(canvas, '04-device-enrolled', commandMask);

    await userEvent.click(unenroll);
    await dialog.findByText('No enrollments yet.');
    await waitFor(() => {
      if (dialog.queryByRole('button', { name: 'Copy command' })) throw new Error('Waiting for token revocation');
    });
    await captureOnboarding(canvas, '05-device-unenrolled');
  },
};

function ControlUpgradePreview() {
  const [granted, setGranted] = useState(false);
  return <CompatOnboardDialog open enabled onClose={() => undefined} onCreateToken={() => undefined}
    onUnenroll={() => undefined} onEnableControl={() => setGranted(true)}
    enrollments={[{ id: 'rebecca', name: 'Rebecca', profile: 'rebecca', status: 'enrolled',
      createdAt: Date.UTC(2026, 11, 12, 12), canEnableControl: true }]}
    generated={granted ? { command: 'bash compat-control', control: true } : null} />;
}

export const EnableEnrolledControl = {
  render: () => <ControlUpgradePreview />,
  tags: ['test'],
  play: async () => {
    const dialog = await within(document.body).findByRole('dialog', { name: 'Device onboarding' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Enable control' }));
    await within(dialog).findByText('Authorization expires after 15 minutes.');
    await captureInRunner(dialog, 'enable-control-command', false, commandMask);
  },
};

// Interactive preview of a signed-in Hub Admin. Compat registers directly to
// the Hub, so this dialog does not ask for a Fleet or inference API key.
export const AuthenticatedDeviceOnboarding = {
  render: () => <MockAdminDeviceCompat authenticated />,
  tags: ['!test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole('button', { name: 'Device onboarding' }));
    const dialog = within(await within(document.body).findByRole('dialog', { name: 'Device onboarding' }));
    await userEvent.click(await dialog.findByRole('button', { name: 'Create token' }));
    await dialog.findByRole('button', { name: 'Copy command' });
  },
};
