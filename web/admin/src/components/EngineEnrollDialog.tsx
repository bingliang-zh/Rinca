import { Button, Modal, TextCopy } from '@hub/shared';

/**
 * Presentational engine-device enrollment dialog: enrollment-token creation,
 * the resulting one-line command, and the enrollment list with unenroll.
 * All state arrives through props; the caller owns the admin API.
 */

export interface EngineEnrollmentRow {
  id: string;
  name: string;
  profile: string | null;
  status: 'pending' | 'enrolled' | 'expired';
  createdAt: number;
  controlEnabled?: boolean;
}

export interface EngineEnrollDialogProps {
  open: boolean;
  onClose: () => void;
  enabled: boolean | null;
  error?: string;
  /** Set once a token was minted; the command is the whole enrollment. */
  generated?: { command: string } | null;
  onCreateToken: () => void;
  enrollments: EngineEnrollmentRow[];
  onUnenroll: (id: string) => void;
  onToggleControl?: (id: string, enabled: boolean) => void;
}

const dateLabel = (at: number) => new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

export function EngineEnrollDialog({
  open, onClose, enabled, error, generated, onCreateToken, enrollments, onUnenroll, onToggleControl,
}: EngineEnrollDialogProps) {
  return (
    <Modal open={open} onClose={onClose} title="Engine enrollment"
      actions={<Button onClick={onClose}>Close</Button>}>
      <div data-engine-enroll>
        <p>Requires a Linux device on the tailnet.</p>
        {enabled === false && <p>Enrollment tokens are unavailable on this Hub.</p>}
        {error && <p role="alert">{error}</p>}

        <h3>1 · Create an enrollment token</h3>
        <Button onClick={onCreateToken} disabled={enabled !== true}>Create enrollment token</Button>

        {generated && (
          <div data-engine-command style={{ marginTop: 12 }}>
            <p style={{ marginBottom: 4 }}>2 · Run this once on the device</p>
            <TextCopy text={generated.command} labels={{ field: 'Enrollment command', copy: 'Copy',
              copyAction: 'Copy command', copied: 'Copied', failed: 'Select and copy the command manually.' }} />
            <p style={{ marginTop: 6, fontSize: 11, opacity: 0.7 }}>The token expires after 24 hours and works once.</p>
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
                      {onToggleControl && row.status === 'enrolled' && (
                        <Button onClick={() => onToggleControl(row.id, !row.controlEnabled)}>
                          {row.controlEnabled ? 'Revoke mode control' : 'Grant mode control'}
                        </Button>
                      )}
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
