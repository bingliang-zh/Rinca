import { useState } from 'react';
import { Button } from '../../../web/shared/src/components/Button';
import WorkspacePreview from './WorkspacePreview';

function ReplyControls() {
  const [phase, setPhase] = useState<'idle' | 'waiting' | 'completed' | 'error'>('idle');
  const completeRightReply = async () => {
    setPhase('waiting');
    try {
      const response = await fetch('/__mock/reply-notification', { method: 'POST' });
      setPhase(response.ok ? 'completed' : 'error');
    } catch { setPhase('error'); }
  };
  return <div style={{ marginBottom: 12 }}>
    <p>Complete the pending Pi reply on the right to hear the production chime. Only that pane should pulse; the workspace’s ! stays until dismissed.</p>
    <Button disabled={phase === 'waiting'} onClick={() => { void completeRightReply(); }}>Complete reply in right pane</Button>
    <p role="status" style={{ minHeight: '1.5em' }}>
      {phase === 'waiting' ? 'Waiting for Pi…' : phase === 'completed' ? 'Right pane received a reply.' : phase === 'error' ? 'Could not complete the mock reply.' : ''}
    </p>
  </div>;
}

export default { title: 'App/Reply notification sound' };
export const Audition = {
  tags: ['!test'], // Manual audio audition, not a screenshot test.
  render: () => <WorkspacePreview hubShell replyNotification entry="/fleet?workspace=ws-yagi"
    lang="en" width={1160} height={540} sessionCount={0} deviceCount={1} bar={<ReplyControls />} />,
};
