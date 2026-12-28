import { lazy, Suspense, type ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { PageLoadingProvider } from '@hub/shared';
import { Layout } from './Layout';
import { ChatPage } from './ChatPage';
import { GenerateProvider } from './contexts/GenerateContext';
import { ChatProvider } from './contexts/ChatContext';

const ImagePage = lazy(() => import('./ImagePage').then((m) => ({ default: m.ImagePage })));
const SpeechPage = lazy(() => import('./SpeechPage').then((m) => ({ default: m.SpeechPage })));
const AgentPage = lazy(() => import('./AgentPage').then((m) => ({ default: m.AgentPage })));
const AgentPreviewPage = lazy(() => import('./AgentPreviewPage').then((m) => ({ default: m.AgentPreviewPage })));
const FleetPage = lazy(() => import('./FleetPage').then((m) => ({ default: m.FleetPage })));
const UsagePage = lazy(() => import('./UsagePage').then((m) => ({ default: m.UsagePage })));
const PricingPage = lazy(() => import('./PricingPage').then((m) => ({ default: m.PricingPage })));
const IndexPage = lazy(() => import('./manual/IndexPage').then((m) => ({ default: m.IndexPage })));
const ApiPage = lazy(() => import('./manual/ApiPage').then((m) => ({ default: m.ApiPage })));
const CodexPage = lazy(() => import('./manual/CodexPage').then((m) => ({ default: m.CodexPage })));
const ComfyUICliPage = lazy(() => import('./manual/ComfyUICliPage').then((m) => ({ default: m.ComfyUICliPage })));
const MediaApiPage = lazy(() => import('./manual/MediaApiPage').then((m) => ({ default: m.MediaApiPage })));
const ChangelogPage = lazy(() => import('./ChangelogPage').then((m) => ({ default: m.ChangelogPage })));
const FaqPage = lazy(() => import('./FaqPage').then((m) => ({ default: m.FaqPage })));
const ComfyUIPage = lazy(() => import('./ComfyUIPage').then((m) => ({ default: m.ComfyUIPage })));

const lazyRoute = (node: ReactNode) => <Suspense fallback={null}>{node}</Suspense>;

export function App({ token, onLogout, trustedLan = false }: { token: string; onLogout: () => void; trustedLan?: boolean }) {
  return (
    <GenerateProvider key={token}>
      <ChatProvider>
        <PageLoadingProvider>
          <BrowserRouter basename="/app">
            <Routes>
              <Route path="/agent/preview/:artifactId" element={lazyRoute(<AgentPreviewPage key={token} token={token} />)} />
              <Route element={<Layout token={token} onLogout={onLogout} trustedLan={trustedLan} />}>
                <Route path="/" element={<Navigate to="/chat" replace />} />
                <Route path="/image/*" element={lazyRoute(<ImagePage token={token} />)} />
                <Route path="/tts/*" element={lazyRoute(<SpeechPage token={token} />)} />
                <Route path="/comfyui" element={lazyRoute(<ComfyUIPage token={token} />)} />
                <Route path="/chat/*" element={<ChatPage token={token} />} />
                <Route path="/agent/*" element={lazyRoute(<AgentPage key={token} token={token} />)} />
                <Route path="/fleet" element={lazyRoute(<FleetPage key={token} token={token} />)} />
                <Route path="/usage" element={<Navigate to="/usage/llm" replace />} />
                <Route path="/usage/*" element={lazyRoute(<UsagePage token={token} />)} />
                <Route path="/pricing" element={lazyRoute(<PricingPage token={token} />)} />
                <Route path="/changelog" element={lazyRoute(<ChangelogPage />)} />
                <Route path="/faq" element={lazyRoute(<FaqPage />)} />
                <Route path="/manual" element={lazyRoute(<IndexPage />)} />
                <Route path="/manual/api" element={<Navigate to="/manual/api/chat" replace />} />
                <Route path="/manual/api/:protocol" element={lazyRoute(<ApiPage />)} />
                <Route path="/manual/codex" element={lazyRoute(<CodexPage />)} />
                <Route path="/manual/comfyui-cli" element={lazyRoute(<ComfyUICliPage />)} />
                <Route path="/manual/media-api" element={lazyRoute(<MediaApiPage />)} />
                <Route path="*" element={<Navigate to="/chat" replace />} />
              </Route>
            </Routes>
          </BrowserRouter>
        </PageLoadingProvider>
      </ChatProvider>
    </GenerateProvider>
  );
}
