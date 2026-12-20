import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties, type SVGProps } from 'react';
import { Button, Modal } from '@hub/shared';
import InputBase from '@mui/material/InputBase';
import { GearIcon } from './chat/GearIcon';
import { agentEligibleEntries as intersectAgentEligible, fetchAgentModels } from './chat/agent';
import { isSafePublicSourceUrl } from './chat/agentSources';
import type { AgentContextCheckpoint, AgentHistorySource } from './chat/agentTypes';
import { setModelDispatchEntries } from './chat/dispatch';
import { ModelReasoningControls } from './chat/ModelReasoningControls';
import { clampReasoningEffort, reasoningControlDisabledForModel, reasoningOptionsForModel } from './chat/reasoningOptions';
import type { ChatApiEndpoint, ChatResponseMetadata, ReasoningEffort } from './chat/types';
import { AttachmentRemove, ChatTextArea } from '@hub/shared';
import { useConfig } from './config';
import { useChat } from './contexts/ChatContext';
import type { ChatAttachment } from './chatSession';
import type { ChatFailedAttempt } from './chatHistory';
import { ChatMessageContent } from './ChatMessageContent';
import { ChatDisplayToggle } from './ChatDisplayToggle';
import chatStyles from './Chat.module.css';
import { HelpTooltip } from './chat/HelpTooltip';
import { KnobSwitch } from '@hub/shared';
import { useT } from './i18n/i18n';
import { ReplyBorder } from './ReplyAttention';
import { useReplySoundActivation } from './replySound';

const SUPPORTED_IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_IMAGE_ATTACHMENTS = 20;
const MAX_IMAGE_ATTACHMENT_BYTES = 30 * 1024 * 1024;

function decodedAttachmentBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(',');
  if (comma === -1) return 0;
  const payload = dataUrl.slice(comma + 1);
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor(payload.length * 3 / 4) - padding);
}

/** Small ? button next to a form caption; hover/focus shows the tooltip.
    Mirrors the usage-card-help pattern from UsageTab/GenerateTab. */
function FieldHelp({ label, text }: { label: string; text: string }) {
  const t = useT();
  return (
    <HelpTooltip label={t('usage.cardHelp', { label })}>{text}</HelpTooltip>
  );
}

export function ChatTab({ token }: { token: string }) {
  useReplySoundActivation();
  const t = useT();
  const cfg = useConfig(token);
  const {
    session, draft, displayMode, reasoningEffort, apiEndpoint, draftAttachments, busy, queue, error,
    agentEligibleEntries, agentSearching, agentCompacting, failure, replyPulse, acknowledgeReply,
    setDraft, setDisplayMode, setModel, setSystem, setReasoningEffort, setApiEndpoint, setDraftAttachments, setAvailableModels,
    setAgentEligibleEntries, setMode,
    send, stop, stopConfirm, resolveStopConfirm, retry, continueInCustom, newChat,
  } = useChat();

  const scrollRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [paramsOpen, setParamsOpen] = useState(false);
  const models = cfg?.chat.models ?? [];
  const modelOptions = useMemo(() => models.map(model => ({ key: model.key, label: model.label })), [models]);
  const selectedModel = models.find((model) => model.key === session.model);
  const selectedEndpoint = useMemo<ChatApiEndpoint | ''>(() => {
    if (!selectedModel) return '';
    if (apiEndpoint && selectedModel.endpoints.includes(apiEndpoint)) return apiEndpoint;
    if (selectedModel.modelId.startsWith('gemini') && selectedModel.endpoints.includes('/chat/completions')) {
      return '/chat/completions';
    }
    return selectedModel.endpoints.includes('/responses') ? '/responses' : selectedModel.endpoints[0] ?? '';
  }, [apiEndpoint, selectedModel]);
  const defaultMode = session.mode === 'default';
  // Search adds tools without changing the selected native API.
  const inferenceEndpoint = selectedEndpoint;
  const reasoningOptions = useMemo(
    () => reasoningOptionsForModel(models, session.model, inferenceEndpoint),
    [inferenceEndpoint, models, session.model],
  );
  const reasoningDisabled = useMemo(
    () => reasoningControlDisabledForModel(models, session.model, inferenceEndpoint),
    [inferenceEndpoint, models, session.model],
  );
  const selectedReasoningEffort = clampReasoningEffort(reasoningEffort, reasoningOptions, selectedModel?.defaultReasoning);
  const canUploadImages = inferenceEndpoint !== ''
    && selectedModel?.supportsImagesByEndpoint?.[inferenceEndpoint] === true;
  const inFlightActivity = { searching: agentSearching, compacting: agentCompacting };
  const defaultEligible = agentEligibleEntries.some((entry) => entry.key === session.model);
  const compactBoundary = session.checkpoint
    ? Math.min(session.checkpoint.covered_history_messages, session.turns.length)
    : 0;
  const failedAttemptsByPosition = useMemo(() => {
    const positions = new Map<number, ChatFailedAttempt[]>();
    for (const attempt of session.failedAttempts ?? []) {
      const attempts = positions.get(attempt.afterTurn) ?? [];
      attempts.push(attempt);
      positions.set(attempt.afterTurn, attempts);
    }
    return positions;
  }, [session.failedAttempts]);
  const failedAttemptsAt = (position: number) => failedAttemptsByPosition.get(position)
    ?.map(attempt => <Fragment key={attempt.id}>
      {/* Defensive: an entry persisted by an earlier build can still hold an
          empty assistant record. Skip it; the failure record below already
          carries the code and message. */}
      {attempt.turns.filter(turn => turn.role === 'user' || turn.content || turn.sources?.length
        || turn.metadata)
        .map((turn, index) => <div className={`chat-bubble chat-${turn.role}`} key={index}
          data-failed-attempt={attempt.id}>
        <div className="chat-role"><span>{turn.role}</span>
          {turn.metadata && <TurnMetrics metadata={turn.metadata} />}
        </div>
        {turn.sources?.length ? <TurnSourcesBlock sources={turn.sources} t={t} /> : null}
        <div className={`chat-content${displayMode === 'markdown' ? ' chat-content-markdown' : ''}`}
          style={messageSurfaceStyle(turn.role)}>
          <ChatMessageContent content={turn.content} attachments={turn.attachments}
            markdown={displayMode === 'markdown'} />
        </div>
      </div>)}
      {!(!busy && (attempt.id === session.retryAttemptId && failure
        || attempt.id === session.failedAttempts?.at(-1)?.id
          && position === session.turns.length && error === attempt.failure.message))
        && <div className="error-box" data-failed-attempt={attempt.id}>{attempt.failure.message}</div>}
    </Fragment>);

  // Push the model list into context once config loads (and any time it changes).
  useEffect(() => {
    if (!cfg) return;
    setModelDispatchEntries(cfg.chat.modelDispatch ?? {});
    setAvailableModels(cfg.chat.models.map((model) => model.key), cfg.chat.defaultModel);
  }, [cfg, setAvailableModels]);

  // Intersect /api/agent/models with the catalog so Default mode is only
  // offered for models that the provider-agnostic agent route can select
  // (spec 22 capability discovery).
  useEffect(() => {
    if (!cfg) return;
    let cancelled = false;
    (async () => {
      const discovery = await fetchAgentModels(token);
      if (cancelled) return;
      setAgentEligibleEntries(
        intersectAgentEligible(discovery.data, cfg.chat.modelDispatch ?? {}),
        discovery.defaultModeEnabled,
      );
    })();
    return () => { cancelled = true; };
  }, [cfg, token, setAgentEligibleEntries]);

  useEffect(() => {
    if (selectedEndpoint !== apiEndpoint) setApiEndpoint(selectedEndpoint);
  }, [apiEndpoint, selectedEndpoint, setApiEndpoint]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [session.turns]);

  useEffect(() => {
    if (!cfg) return;
    if (reasoningEffort !== selectedReasoningEffort) {
      setReasoningEffort(selectedReasoningEffort);
    }
  }, [cfg, reasoningEffort, selectedReasoningEffort, setReasoningEffort]);

  useEffect(() => {
    if (!canUploadImages && draftAttachments.length > 0) setDraftAttachments([]);
  }, [canUploadImages, draftAttachments.length, setDraftAttachments]);

  async function addImages(files: FileList | null) {
    if (!files) return;
    const selected = Array.from(files);
    const unsupported = selected.find((file) => !SUPPORTED_IMAGE_MEDIA_TYPES.has(file.type.trim().toLowerCase()));
    if (unsupported) {
      setAttachmentError(t('chat.image.unsupported'));
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }
    // Agent requests only carry the retained history tail after the committed
    // checkpoint. Older image bytes have already been summarized and are never
    // sent again, so they must not consume this turn's request quota.
    const retainedHistoryStart = session.mode === 'default' && session.checkpoint
      ? Math.min(session.checkpoint.covered_history_messages, session.turns.length)
      : 0;
    const requestAttachments = [
      ...session.turns.slice(retainedHistoryStart).flatMap((turn) => turn.attachments ?? []),
      ...queue.flatMap((message) => message.attachments),
      ...draftAttachments,
    ];
    if (requestAttachments.length + selected.length > MAX_IMAGE_ATTACHMENTS) {
      setAttachmentError(t('chat.image.tooMany', { count: MAX_IMAGE_ATTACHMENTS }));
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }
    const existingBytes = requestAttachments.reduce(
      (total, attachment) => total + decodedAttachmentBytes(attachment.dataUrl),
      0,
    );
    const selectedBytes = selected.reduce((total, file) => total + file.size, 0);
    if (existingBytes + selectedBytes > MAX_IMAGE_ATTACHMENT_BYTES) {
      setAttachmentError(t('chat.image.totalTooLarge'));
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }
    const oversized = selected.find((file) => file.size > 10 * 1024 * 1024);
    if (oversized) {
      setAttachmentError(t('chat.image.tooLarge'));
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }
    try {
      const attachments = await Promise.all(selected.map((file) => new Promise<ChatAttachment>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve({
          id: crypto.randomUUID(),
          name: file.name,
          mediaType: file.type.trim().toLowerCase(),
          dataUrl: String(reader.result),
        });
        reader.onerror = () => reject(new Error(t('chat.image.readFailed')));
        reader.readAsDataURL(file);
      })));
      setDraftAttachments([...draftAttachments, ...attachments]);
      setAttachmentError(null);
    } catch (err: any) {
      setAttachmentError(err?.message ?? t('chat.image.readFailed'));
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    await send(token);
  }

  function chooseImages() {
    fileInputRef.current?.click();
  }

  const controlsFields = (
    <>
      <ModelReasoningControls idPrefix="chat" models={modelOptions} modelKey={session.model}
        onModelChange={setModel} reasoningOptions={reasoningOptions} reasoningValue={selectedReasoningEffort}
        onReasoningChange={value => setReasoningEffort(value as ReasoningEffort)} disabled={!cfg}
        reasoningDisabled={reasoningDisabled} endpoint={{
          value: selectedEndpoint,
          options: selectedModel?.endpoints.map(value => ({ value, label: apiLabel(value, t) })) ?? [],
          disabled: !selectedModel || selectedModel.endpoints.length < 2,
          onChange: value => setApiEndpoint(value as ChatApiEndpoint),
        }} />
      <div className="chat-opt">
        <span className="chat-opt-caption chat-mode-caption">
          {t('chat.mode.label')}
          <FieldHelp label={t('chat.mode.label')} text={t('chat.mode.infoTooltip')} />
        </span>
        <span className="chat-opt-switch">
          <KnobSwitch
            checked={defaultMode}
            onToggle={(next) => setMode(next ? 'default' : 'custom')}
            label={t('chat.mode.label')}
            icon={<CustomChatIcon />}
            checkedIcon={<AgentModeIcon />}
            checkedSide="right"
            disabled={!cfg || (!defaultEligible && !defaultMode)}
          />
        </span>
      </div>
      {/* The system prompt stays editable in web-search mode too: the hub
          prepends it to the server-owned web-search prompt (spec 22). */}
      <div className="chat-opt">
        <label className="chat-opt-caption" htmlFor="chat-field-system">
          {t('chat.field.system')}
        </label>
        <InputBase
          className={chatStyles.optInput}
          id="chat-field-system"
          value={session.system}
          onChange={(e) => setSystem(e.target.value)}
        />
      </div>
    </>
  );

  return (
    <div className={`chat ${chatStyles.root}`} onPointerDownCapture={replyPulse ? acknowledgeReply : undefined}
      onKeyDownCapture={replyPulse ? acknowledgeReply : undefined}>
      <div className="chat-controls">
        <div className="chat-controls-fields">{controlsFields}</div>
        <Button
          variant="outline"
          className="chat-params-toggle"
          title={t('chat.button.params')}
          aria-label={t('chat.button.params')}
          aria-expanded={paramsOpen}
          aria-controls="chat-params-drawer"
          onClick={() => setParamsOpen((open) => !open)}
        >
          <GearIcon />
          <span className="chat-params-summary">{selectedModel?.label ?? t('chat.field.model')}</span>
        </Button>
        <Button variant="outline" onClick={newChat} disabled={session.turns.length === 0 && !busy}>
          {t('chat.button.newChat')}
        </Button>
        {paramsOpen && (
          <div id="chat-params-drawer" className="chat-params-drawer">{controlsFields}</div>
        )}
      </div>

      <div className="chat-messages-frame">
        <ReplyBorder pulse={replyPulse} />
        <div className="chat-messages" ref={scrollRef}>
          {/* A failure-only conversation has no committed turns but is not
              empty: the archived attempts rendered below are its transcript. */}
          {session.turns.length === 0 && !session.failedAttempts?.length && (
            <div className="chat-empty">{t('chat.empty')}</div>
          )}
          {session.turns.map((turn, index) => (
            <Fragment key={turn.id}>
              {failedAttemptsAt(index)}
              {session.checkpoint && index === compactBoundary && (
                <CompactMarker checkpoint={session.checkpoint} t={t} />
              )}
              <div className={`chat-bubble chat-${turn.role}`}>
                <div className="chat-role">
                  <span>{turn.role}</span>
                  {turn.role === 'assistant' && turn.pending && (
                    <TurnActivity searching={inFlightActivity.searching} compacting={inFlightActivity.compacting} t={t} />
                  )}
                  {turn.role === 'assistant' && turn.metadata && <TurnMetrics metadata={turn.metadata} />}
                </div>
                {turn.role === 'assistant' && turn.sources && turn.sources.length > 0 && (
                  <TurnSourcesBlock sources={turn.sources} t={t} />
                )}
                <div
                  className={`chat-content${displayMode === 'markdown' ? ' chat-content-markdown' : ''}`}
                  style={messageSurfaceStyle(turn.role)}
                >
                  <ChatMessageContent
                    content={turn.content}
                    attachments={turn.attachments}
                    markdown={displayMode === 'markdown'}
                    pending={turn.pending}
                  />
                </div>
                {turn.error && (index !== session.turns.length - 1 || error !== turn.error)
                  && <div className="error-box">{turn.error}</div>}
              </div>
            </Fragment>
          ))}
          {failedAttemptsAt(session.turns.length)}
          {session.checkpoint && compactBoundary === session.turns.length && session.turns.length > 0 && (
            <CompactMarker checkpoint={session.checkpoint} t={t} />
          )}
          {error && <div className="error-box">{error}</div>}
          {failure && !busy && (
            <div className="chat-failure" role="alert">
              <div className="chat-failure-message">{failure.message}</div>
              <div className="chat-failure-actions">
                {failure.retryable && (
                  <Button variant="primary" size="sm" onClick={() => retry(token)}>{t('chat.failure.retry')}</Button>
                )}
                <Button variant="outline" size="sm" onClick={() => continueInCustom(token)}>{t('chat.failure.continueCustom')}</Button>
              </div>
            </div>
          )}
        </div>
        <ChatDisplayToggle displayMode={displayMode} setDisplayMode={setDisplayMode} t={t} />
      </div>

      <form className="chat-input" onSubmit={submit}>
        {draftAttachments.length > 0 && (
          <div className="chat-attachments" aria-label={t('chat.image.attachments')}>
            {draftAttachments.map((attachment) => (
              <div className="chat-attachment" key={attachment.id}>
                <img src={attachment.dataUrl} alt={attachment.name} />
                <AttachmentRemove
                  type="button"
                  onClick={() => setDraftAttachments(draftAttachments.filter((item) => item.id !== attachment.id))}
                  aria-label={`${t('common.delete')} ${attachment.name}`}
                >
                  ×
                </AttachmentRemove>
              </div>
            ))}
          </div>
        )}
        <ChatTextArea
          multiline
          rows={3}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            // Enter confirms the current candidate while an IME composition
            // is active; it must not also submit the chat message.
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send(token);
            }
          }}
          placeholder={t('chat.input.placeholder')}
          disabled={!cfg}
        />
        <div className="chat-input-footer">
          <div className="chat-input-tools">
            {queue.length > 0 && (
              <span className="chat-queue-chip">{t('chat.queue.pending', { count: queue.length })}</span>
            )}
            {canUploadImages && (
              <>
                <input
                  ref={fileInputRef}
                  className="chat-file-input"
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  multiple
                  onChange={(e) => { void addImages(e.target.files); }}
                />
                <Button type="button" variant="outline" size="sm" onClick={chooseImages}>
                  {t('chat.image.attach')}
                </Button>
              </>
            )}
            {attachmentError && <span className="chat-attachment-error">{attachmentError}</span>}
          </div>
          <div className="chat-actions">
            {busy ? (
              <Button type="button" variant="danger" onClick={stop}>{t('common.stop')}</Button>
            ) : (
              <Button type="submit" variant="primary" disabled={(!draft.trim() && draftAttachments.length === 0) || !session.model}>{t('common.send')}</Button>
            )}
          </div>
        </div>
      </form>
      <Modal
        open={stopConfirm}
        onClose={() => { /* no-op: a choice is required */ }}
        title={t('chat.stop.confirm.title')}
        actions={
          <>
            <Button type="button" variant="outline" size="sm" onClick={() => resolveStopConfirm('discard')}>
              {t('chat.stop.confirm.discard')}
            </Button>
            <Button type="button" variant="primary" size="sm" onClick={() => resolveStopConfirm('flush')}>
              {t('chat.stop.confirm.send')}
            </Button>
          </>
        }
      >
        <p className="chat-stop-confirm-text">{t('chat.stop.confirm.question', { count: queue.length })}</p>
      </Modal>
    </div>
  );
}

function messageSurfaceStyle(role: 'user' | 'assistant'): CSSProperties {
  return {
    '--chat-message-bg': `var(--chat-${role}-message-bg)`,
    '--chat-message-fg': `var(--chat-${role}-message-fg)`,
    '--chat-message-border': `var(--chat-${role}-message-border)`,
  } as CSSProperties;
}

/** Always-visible block above the assistant message body: the tool's
    returned reference links. Not a hover popout, so the links are always
    reachable (spec 48). */
function TurnSourcesBlock({ sources, t }: { sources: AgentHistorySource[]; t: (key: string, vars?: Record<string, string | number>) => string }) {
  return (
    <div className="chat-sources-block">
      <div className="chat-sources-block-label">{t('chat.sources.label', { n: sources.length })}</div>
      <ul className="chat-sources-list">
        {sources.map((source) => (
          <li key={source.url} className="chat-source-item">
            {isSafePublicSourceUrl(source.url) ? (
              <a href={source.url} target="_blank" rel="noopener noreferrer" className="chat-source-link">
                {source.title || source.url}
              </a>
            ) : (
              <span className="chat-source-link chat-source-unsafe">{source.title || source.url}</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Blinking activity item in the assistant role row while the turn is in
    flight: searching/compacting when the agent is working, "thinking" otherwise. */
function TurnActivity({ searching, compacting, t }: { searching: boolean; compacting: boolean; t: (key: string) => string }) {
  const items: string[] = [];
  if (searching) items.push(t('chat.agent.searching'));
  if (compacting) items.push(t('chat.agent.compacting'));
  if (items.length === 0) items.push(t('chat.agent.thinking'));
  return (
    <>
      {items.map((label) => (
        <span key={label} className="chat-role-status" role="status" aria-live="polite">{label}</span>
      ))}
    </>
  );
}

function CompactMarker({ checkpoint, t }: { checkpoint: AgentContextCheckpoint; t: (key: string) => string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="chat-compact">
      <button
        type="button"
        className="chat-compact-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {t('chat.compact.marker')}
      </button>
      {open && (
        <div className="chat-compact-summary">
          <ChatMessageContent content={checkpoint.summary} markdown />
        </div>
      )}
    </div>
  );
}

function apiLabel(endpoint: ChatApiEndpoint, t: (key: string) => string): string {
  if (endpoint === '/responses') return t('chat.api.responses');
  if (endpoint === '/messages') return t('chat.api.messages');
  return t('chat.api.chatCompletions');
}

/** Inline metrics in the assistant role row (no popout, spec 48):
    first-token latency and decode speed, plain wording on one line. */
function TurnMetrics({ metadata }: { metadata: ChatResponseMetadata }) {
  const t = useT();
  const parts: string[] = [];
  if (metadata.ttftMs !== null) parts.push(t('chat.turn.firstToken', { duration: formatDuration(metadata.ttftMs) }));
  if (metadata.decodeTokensPerSecond !== null) {
    parts.push(t('chat.turn.decodeTps', { rate: formatRate(metadata.decodeTokensPerSecond) }));
  } else if (metadata.decodeCharsPerSecond !== null) {
    parts.push(t('chat.turn.decodeCps', { rate: formatRate(metadata.decodeCharsPerSecond) }));
  }
  if (parts.length === 0) return null;
  return <span className="chat-meta-inline">{parts.join(' \u00b7 ')}</span>;
}

function formatDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

function formatRate(value: number): string {
  return value >= 100 ? Math.round(value).toString() : value.toFixed(1);
}

/** Square chat-bubble glyph on the knob's rest face: agent mode is off. */
function CustomChatIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...props}
    >
      <path d="M4 4.5h16v10.5H9.5L4 19.5V4.5Z" />
    </svg>
  );
}

/** Small agent glyph on the knob's checked face: agent mode is on. */
function AgentModeIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
      {...props}
    >
      <rect x="4.5" y="9" width="15" height="10" rx="2" />
      <path d="M12 9V6" />
      <circle cx="12" cy="4.6" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="9.2" cy="14" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="14.8" cy="14" r="1.1" fill="currentColor" stroke="none" />
    </svg>
  );
}
