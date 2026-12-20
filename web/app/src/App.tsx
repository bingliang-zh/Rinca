import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { PageLoadingProvider } from '@hub/shared';
import { Layout } from './Layout';
import { ImagePage } from './ImagePage';
import { SpeechPage } from './SpeechPage';
import { AgentPage } from './AgentPage';
import { AgentPreviewPage } from './AgentPreviewPage';
import { FleetPage } from './FleetPage';
import { ChatPage } from './ChatPage';
import { UsagePage } from './UsagePage';
import { PricingPage } from './PricingPage';
import { IndexPage } from './manual/IndexPage';
import { ApiPage } from './manual/ApiPage';
import { CodexPage } from './manual/CodexPage';
import { ClaudeCodePage } from './manual/ClaudeCodePage';
import { DeepSeekHarnessPage } from './manual/DeepSeekHarnessPage';
import { HermesPage } from './manual/HermesPage';
import { ComfyUICliPage } from './manual/ComfyUICliPage';
import { MediaApiPage } from './manual/MediaApiPage';
import { ChangelogPage } from './ChangelogPage';
import { FaqPage } from './FaqPage';
import { ComfyUIPage } from './ComfyUIPage';
import { GenerateProvider } from './contexts/GenerateContext';
import { ChatProvider } from './contexts/ChatContext';

export function App({ token, onLogout, trustedLan = false }: { token: string; onLogout: () => void; trustedLan?: boolean }) {
  return (
    <GenerateProvider key={token}>
      <ChatProvider>
        <PageLoadingProvider>
          <BrowserRouter basename="/app">
            <Routes>
              <Route path="/agent/preview/:artifactId" element={<AgentPreviewPage key={token} token={token} />} />
              <Route element={<Layout token={token} onLogout={onLogout} trustedLan={trustedLan} />}>
                <Route path="/" element={<Navigate to="/chat" replace />} />
                <Route path="/image/*" element={<ImagePage token={token} />} />
                <Route path="/tts/*" element={<SpeechPage token={token} />} />
                <Route path="/comfyui" element={<ComfyUIPage token={token} />} />
                <Route path="/chat/*" element={<ChatPage token={token} />} />
                <Route path="/agent/*" element={<AgentPage key={token} token={token} />} />
                <Route path="/fleet" element={<FleetPage key={token} token={token} />} />
                <Route path="/usage" element={<Navigate to="/usage/llm" replace />} />
                <Route path="/usage/*" element={<UsagePage token={token} />} />
                <Route path="/pricing" element={<PricingPage token={token} />} />
                <Route path="/changelog" element={<ChangelogPage />} />
                <Route path="/faq" element={<FaqPage />} />
                <Route path="/manual" element={<IndexPage />} />
                <Route path="/manual/api" element={<Navigate to="/manual/api/chat" replace />} />
                <Route path="/manual/api/:protocol" element={<ApiPage />} />
                <Route path="/manual/claude-code" element={<ClaudeCodePage />} />
                <Route path="/manual/codex" element={<CodexPage />} />
                <Route path="/manual/deepseek-harness" element={<DeepSeekHarnessPage />} />
                <Route path="/manual/hermes" element={<HermesPage />} />
                <Route path="/manual/comfyui-cli" element={<ComfyUICliPage />} />
                <Route path="/manual/media-api" element={<MediaApiPage />} />
                <Route path="*" element={<Navigate to="/chat" replace />} />
              </Route>
            </Routes>
          </BrowserRouter>
        </PageLoadingProvider>
      </ChatProvider>
    </GenerateProvider>
  );
}
