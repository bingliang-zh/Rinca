import { useState } from 'react';
import { ChatProvider } from './views/ChatSession.jsx';
import { KanbanStateProvider } from './views/Kanban.jsx';
import { normalizeBoard } from './views/kanbanLayout.js';

export const SIZES = [
  { id: 'mobile', width: 320, height: 360 },
  { id: 'narrow', width: 180, height: 240 },
  { id: 'tiny', width: 96, height: 120 },
  { id: 'short', width: 320, height: 96 },
  { id: 'micro', width: 32, height: 24 },
  { id: 'desktop', width: 640, height: 360 },
];
const CHAT = [['s3', { busy: false, messages: [
  { key: 'intro', role: 'system', text: 'spark · mock session' },
  { key: 'user', role: 'user', text: 'Keep the input visible when this pane gets small.' },
  { key: 'reply', role: 'assistant', text: '### Layout check\n\nClose first, then composer. History scrolls locally.\n\n`a-very-long-unbroken-token-that-must-not-expand-this-pane`' },
] }]];

export function PreviewProviders({ children }) {
  const [board, setBoard] = useState(() => normalizeBoard({}));
  return <ChatProvider initialSessions={CHAT}>
    <KanbanStateProvider store={{ value: board, setValue: setBoard, error: null }}>{children}</KanbanStateProvider>
  </ChatProvider>;
}
