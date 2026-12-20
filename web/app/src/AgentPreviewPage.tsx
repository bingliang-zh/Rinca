import { useMemo } from 'react';
import { useParams } from 'react-router-dom';
import { agentApi } from './harness/api';
import { AgentPreview } from './harness/AgentPreview';
import './harness/agent.module.css';

export function AgentPreviewPage({ token }: { token: string }) {
  const { artifactId = '' } = useParams();
  const api = useMemo(() => agentApi(token), [token]);
  return <main className="layout agent-preview-page">
    <AgentPreview id={artifactId} api={api} showToolbar={false} />
  </main>;
}
