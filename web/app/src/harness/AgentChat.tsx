import historyText from '../HistoryTypography.module.css';
import { useEffect, useRef, useState } from 'react';
import { AttachmentRemove, ChatTextArea, Button, SquareTextField } from '@hub/shared';
import { useT } from '../i18n/i18n';
import type { AgentAttachment, AgentDetail } from './api';
import { AgentContext } from './AgentContext';
import { AgentTranscript } from './AgentTranscript';
import { GearIcon } from '../chat/GearIcon';
import type { AgentApi } from './api';
import { piThinkingChoice } from './piThinking';
import type { ProviderModelOption } from '../config';
import { AgentArtifacts } from './AgentArtifacts';
import { ChatDisplayToggle } from '../ChatDisplayToggle';
import type { ChatDisplayMode } from '../chatSession';
import { ModelReasoningControls, type ModelControlOption } from '../chat/ModelReasoningControls';
import chatStyles from '../Chat.module.css';

export interface DraftFile { localId: string; file: File; preview?: string; uploading: boolean; uploaded?: AgentAttachment; error?: string }
export interface AgentDraft { text: string; files: DraftFile[] }
export function AgentChat({ models, modelOptions, detail, draft, busy, selection, contextIsCurrent, displayMode, onDisplayMode, onText, onFiles, onRemove, onSend, onNew, onControl, onSelection, onDownload, loadAttachment, api }: {
  api: AgentApi;
  displayMode: ChatDisplayMode; onDisplayMode: (mode: ChatDisplayMode) => void;
  modelOptions: ModelControlOption[];
  /** The full catalog rows, for the tiers the runtime cannot express. */
  models: ProviderModelOption[];
  detail?: AgentDetail; draft: AgentDraft; busy: boolean;
  selection: { modelKey: string; thinkingLevel: string };
  /** False while the pick differs from the model the context reading is about. */
  contextIsCurrent: boolean;
  onText: (text: string) => void; onFiles: (files: File[]) => void; onRemove: (id: string) => void;
  onSend: () => void; onNew: () => void; onControl: (action: string, note?: string) => void;
  loadAttachment: (id: string) => Promise<Blob>;
  onSelection: (modelKey: string, thinkingLevel: string) => void; onDownload: (path: string, name: string) => void;
}) {
  const t = useT();
  const [recoveryNote, setRecoveryNote] = useState('');
  const [paramsOpen, setParamsOpen] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const messages = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const state = detail?.state;
  const model = modelOptions.find(model => model.key === selection.modelKey);
  useEffect(() => { if (stick.current && messages.current) messages.current.scrollTop = messages.current.scrollHeight; }, [detail?.messages]);
  const hasInput = draft.text.trim() || draft.files.length;
  const reasonKey = `agent.reason.${state?.reason}`;
  const reason = t(reasonKey) === reasonKey ? state?.reason : t(reasonKey);
  const thinking = piThinkingChoice(models.find(item => item.key === selection.modelKey));
  const thinkingLevels = model?.reasoningOptions ?? ['off'];
  // The tier travels unchanged; the page clamps it against the new model, which
  // keeps the current tier when it can honour it and otherwise falls back to
  // that model's own default rather than an arbitrary entry.
  const selectModel = (key: string) => onSelection(key, selection.thinkingLevel);
  const canPause = state?.status === 'running';
  const canResume = state && ['paused', 'blocked', 'limited'].includes(state.status);
  const canStop = state && (state.active || state.queue.length > 0 || canPause || canResume || ['queued', 'running'].includes(state.compact));
  const controlsFields = (prefix: string) => <>
    <ModelReasoningControls idPrefix={prefix} models={modelOptions} modelKey={selection.modelKey}
      onModelChange={selectModel} reasoningOptions={thinkingLevels}
      reasoningValue={thinkingLevels.includes(selection.thinkingLevel) ? selection.thinkingLevel : 'off'}
      // Never locked: a pick is local and rides with the next message, so a
      // running turn does not stop the user from choosing the next one.
      reasoningUnavailable={thinking.unavailable.length
        ? { values: thinking.unavailable, reason: t('agent.reasoningUnsupported') } : undefined}
      onReasoningChange={level => onSelection(selection.modelKey, level)}
      reasoningDisabled={!model} modelClassName="agent-select-model" reasoningClassName="agent-select-thinking" />
    <AgentContext detail={detail} busy={busy} stale={!contextIsCurrent}
      onCompact={() => onControl('compact')} />
  </>;
  const desktopFields = controlsFields('agent');
  const mobileFields = paramsOpen ? controlsFields('agent-mobile') : null;
  return <div className={`chat agent-chat ${chatStyles.root}`}>
    <div className="chat-controls">
      <div className="chat-controls-fields">{desktopFields}</div>
      <Button variant="outline" className="chat-params-toggle" title={t('chat.button.params')}
        aria-label={t('chat.button.params')} aria-expanded={paramsOpen} aria-controls="agent-params-drawer"
        onClick={() => setParamsOpen(open => !open)}>
        <GearIcon /><span className="chat-params-summary">{model?.label ?? t('chat.field.model')}</span>
      </Button>
      <Button variant="outline" disabled={busy} onClick={onNew}>{t('chat.button.newChat')}</Button>
      {paramsOpen && <div id="agent-params-drawer" className="chat-params-drawer">{mobileFields}</div>}
    </div>
    <div className="chat-messages-frame">
      <div className="chat-messages" ref={messages} onScroll={() => { const el = messages.current;
        if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
        {state?.goal && <section className="agent-goal" aria-label={t('agent.goal')}>
          <strong>{state.goal.objective}</strong><p>{state.goal.progress}</p>
          {state.goal.blocker && <p className="chat-attachment-error">{state.goal.blocker}</p>}
          <ul>{state.goal.criteria.map(criterion => <li key={criterion}>{criterion}</li>)}</ul>
          {state.goal.nextAction && <div>{t('agent.nextAction')}: {state.goal.nextAction}</div>}
          {state.goal.evidence.map((item, index) => <details key={index}><summary>{item.criterion}</summary><pre>{item.observation}</pre></details>)}
        </section>}
        {state?.reason && <div className="agent-state-note">{reason}</div>}
        {state?.needsRecovery && <div className="chat-failure">
          <p>{t('agent.recoveryHint')}</p>
          <SquareTextField value={recoveryNote} onChange={e => setRecoveryNote(e.target.value)} inputProps={{ 'aria-label': t('agent.recoveryNote') }} />
          <Button disabled={busy || !recoveryNote.trim()} onClick={() => onControl('resolve-recovery', recoveryNote)}>{t('agent.resolveRecovery')}</Button>
        </div>}
        {!detail?.messages.length && <div className="chat-empty">{t('agent.empty')}</div>}
        <AgentTranscript messages={detail?.messages ?? []} loadAttachment={loadAttachment} onDownload={onDownload} markdown={displayMode === 'markdown'} />
        <AgentArtifacts key={detail?.state.id ?? 'new'} changed={detail?.revision}
          artifacts={detail?.artifacts ?? detail?.messages.flatMap(message => message.artifacts ?? []) ?? []} api={api} />
      </div>
      <ChatDisplayToggle displayMode={displayMode} setDisplayMode={onDisplayMode} t={t} />
    </div>
    <form className="chat-input" aria-label={t('agent.message')} onSubmit={e => { e.preventDefault(); onSend(); }}
      onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); onFiles(Array.from(e.dataTransfer.files)); }}>
      {draft.files.length > 0 && <div className="chat-attachments">
        {draft.files.map(file => <div className="agent-draft-file" key={file.localId}>
          <div className="chat-attachment">{file.preview ? <img src={file.preview} alt={file.file.name} /> : <span>{file.file.name}</span>}
            <AttachmentRemove aria-label={`${t('common.delete')} ${file.file.name}`} type="button" onClick={() => onRemove(file.localId)}>×</AttachmentRemove>
          </div>
          {file.uploading && <span className={historyText.meta}>{t('agent.uploading')}</span>}
          {file.error && <span className="chat-attachment-error">{file.error}</span>}
        </div>)}
      </div>}
      <ChatTextArea multiline minRows={3} maxRows={6} value={draft.text} disabled={busy}
        inputProps={{ 'aria-label': t('agent.message'), maxLength: 1048576 }} placeholder={t('chat.input.placeholder')}
        onChange={e => onText(e.target.value)} onPaste={e => { const files = Array.from(e.clipboardData.files);
          if (files.length) { e.preventDefault(); onFiles(files); } }}
        onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); if (!busy && hasInput && !draft.files.some(file => !file.uploaded)) onSend(); } }} />
      <div className="chat-input-footer">
        <div className="chat-input-tools">
          {state && <span className="agent-task-status" role="status" data-status={state.status}>
            <span className="agent-task-dot" aria-hidden="true" />{t(`agent.taskStatus.${state.status}`)}
          </span>}
          <input className="chat-file-input" type="file" multiple ref={fileInput} aria-label={t('agent.attachFiles')}
            onChange={e => { onFiles(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
          <Button type="button" variant="outline" size="sm" onClick={() => fileInput.current?.click()}>{t('agent.attachFiles')}</Button>
          {!!state?.queue.length && <span className="chat-queue-chip">{t('agent.queued', { count: state.queue.length })}</span>}
        </div>
        <div className="agent-actions">
          {canPause && <Button type="button" size="sm" variant="outline" onClick={() => onControl('pause')}>{t('agent.pause')}</Button>}
          {canResume && <Button type="button" size="sm" variant="outline"
            disabled={busy || state.needsRecovery} onClick={() => onControl('resume')}>{t('common.resume')}</Button>}
          {canStop && <Button type="button" variant="danger" onClick={() => onControl('stop')}>{t('common.stop')}</Button>}
          <Button type="submit" variant="primary" disabled={busy || !model || !hasInput || state?.needsRecovery || draft.files.some(file => !file.uploaded)}>{t('common.send')}</Button>
        </div>
      </div>
    </form>
  </div>;
}
