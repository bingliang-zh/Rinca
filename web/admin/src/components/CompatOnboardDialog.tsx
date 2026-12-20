import { Button, Modal, TextCopy } from '@hub/shared';

/**
 * Presentational device-compat onboarding dialog: token creation, the
 * resulting one-line command, and the enrolled-device list with unenroll.
 * All state arrives through props; the caller owns the admin API.
 */

export interface CompatEnrollmentRow {
  id: string;
  name: string;
  profile: string | null;
  status: 'pending' | 'enrolled' | 'expired';
  createdAt: number;
  canEnableControl?: boolean;
}

export interface CompatOnboardDialogProps {
  open: boolean;
  onClose: () => void;
  enabled: boolean | null;
  error?: string;
  /** Set once a token was minted; the command is the whole enrollment. */
  generated?: { command: string; control?: boolean } | null;
  onCreateToken: () => void;
  enrollments: CompatEnrollmentRow[];
  onUnenroll: (id: string) => void;
  onEnableControl?: (id: string) => void;
}

const dateLabel = (at: number) => new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

export function CompatOnboardDialog({
  open, onClose, enabled, error, generated, onCreateToken, enrollments, onUnenroll, onEnableControl,
}: CompatOnboardDialogProps) {
  return (
    <Modal open={open} onClose={onClose} title="Device onboarding"
      actions={<Button onClick={onClose}>Close</Button>}>
      <div data-compat-onboard>
        <p>Requires a Linux device on the tailnet.</p>
        {enabled === false && <p>Token creation is unavailable on this Hub.</p>}
        {error && <p role="alert">{error}</p>}

        <h3>1 · Create an enrollment token</h3>
        <Button onClick={onCreateToken} disabled={enabled !== true}>Create token</Button>

        {generated && (
          <div data-compat-command style={{ marginTop: 12 }}>
            <p style={{ marginBottom: 4 }}>{generated.control ? 'Run on the enrolled device to enable control' : '2 · Run on the device'}</p>
            <TextCopy text={generated.command} labels={{ field: generated.control ? 'Enable control command' : 'Enrollment command', copy: 'Copy',
              copyAction: 'Copy command', copied: 'Copied', failed: 'Select and copy the command manually.' }} />
            <p style={{ marginTop: 6, fontSize: 11, opacity: 0.7 }}>{generated.control ? 'Authorization expires after 15 minutes.' : 'Token expires after 24 hours.'}</p>
          </div>
        )}

        <h3 style={{ marginTop: 18 }}>Enrollments</h3>
        {enrollments.length === 0
          ? <p style={{ opacity: 0.7 }}>No enrollments yet.</p>
          : (
            <table style={{ width: '100%', borderCollapse: 'collapse' }} aria-label="Enrollments">
              <thead>
                <tr>
                  <th style={{ textAlign: 'left', padding: '4px 8px' }}>Device</th>
                  <th style={{ textAlign: 'left', padding: '4px 8px' }}>Status</th>
                  <th style={{ textAlign: 'right', padding: '4px 8px' }} />
                </tr>
              </thead>
              <tbody>
                {enrollments.map((row) => (
                  <tr key={row.id}>
                    <td style={{ padding: '4px 8px', overflowWrap: 'anywhere' }}>
                      {row.name}
                      {row.profile && <small style={{ display: 'block', opacity: 0.7 }}>Profile: <span>{row.profile}</span></small>}
                    </td>
                    <td style={{ padding: '4px 8px' }}>{row.status === 'enrolled' ? `Enrolled ${dateLabel(row.createdAt)}` : row.status === 'expired' ? 'Expired' : 'Pending'}</td>
                    <td style={{ textAlign: 'right', padding: '4px 8px' }}>
                      {row.canEnableControl && onEnableControl && <Button onClick={() => onEnableControl(row.id)}>Enable control</Button>}
                      <Button onClick={() => onUnenroll(row.id)}>{row.status === 'enrolled' ? 'Unenroll' : 'Revoke'}</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
      </div>
    </Modal>
  );
}
