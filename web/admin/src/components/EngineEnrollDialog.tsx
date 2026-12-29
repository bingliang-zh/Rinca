import { useState } from 'react';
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
}

export interface EngineEnrollDialogProps {
  open: boolean;
  onClose: () => void;
  enabled: boolean | null;
  error?: string;
  /** Set once a token was minted; the command is the whole enrollment. */
  generated?: { command: string; windowsCommand?: string } | null;
  onCreateToken: () => void;
  enrollments: EngineEnrollmentRow[];
  onUnenroll: (id: string) => void;
}

const dateLabel = (at: number) => new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

export function EngineEnrollDialog({
  open, onClose, enabled, error, generated, onCreateToken, enrollments, onUnenroll,
}: EngineEnrollDialogProps) {
  const [confirming, setConfirming] = useState<EngineEnrollmentRow | null>(null);
  const handleClose = () => {
    setConfirming(null);
    onClose();
  };
  return (
    <>
    <Modal open={open} onClose={handleClose} title="Engine enrollment"
      actions={<Button onClick={handleClose}>Close</Button>}>
      <div data-engine-enroll>
        {enabled === false && <p>Enrollment tokens are unavailable on this Hub.</p>}
        {error && <p role="alert">{error}</p>}

        <h3>1 · Create an enrollment token</h3>
        <Button onClick={onCreateToken} disabled={enabled !== true}>Create enrollment token</Button>

        {generated && (
          <div data-engine-command style={{ marginTop: 12 }}>
            <p style={{ marginBottom: 4 }}>2 · Run one command on the device</p>
            <p>Linux / macOS · Bash</p>
            <TextCopy text={generated.command} labels={{ field: 'Enrollment command', copy: 'Copy',
              copyAction: 'Copy command', copied: 'Copied', failed: 'Select and copy the command manually.' }} />
            {generated.windowsCommand && <>
              <p>Windows · PowerShell</p>
              <TextCopy text={generated.windowsCommand} labels={{ field: 'Windows enrollment command', copy: 'Copy',
                copyAction: 'Copy Windows command', copied: 'Copied', failed: 'Select and copy the command manually.' }} />
            </>}
            <p style={{ marginTop: 6, fontSize: 11, opacity: 0.7 }}>Both commands share one token. It expires after 24 hours and works once.</p>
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
                      <Button onClick={() => (row.status === 'enrolled' ? setConfirming(row) : onUnenroll(row.id))}>
                        {row.status === 'enrolled' ? 'Unenroll' : 'Revoke'}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
      </div>
    </Modal>
    <Modal
      open={open && confirming !== null}
      onClose={() => setConfirming(null)}
      title="Unenroll device?"
      actions={<>
        <Button variant="outline" size="sm" onClick={() => setConfirming(null)}>Cancel</Button>
        <Button variant="danger" size="sm" onClick={() => {
          if (!confirming) return;
          const id = confirming.id;
          setConfirming(null);
          onUnenroll(id);
        }}>Unenroll</Button>
      </>}>
      <p style={{ fontWeight: 600, marginBottom: 4 }}>{confirming?.name}</p>
      <p style={{ opacity: 0.8 }}>This removes the device from your Hub and revokes its access.</p>
    </Modal>
    </>
  );
}
