import net from 'node:net';
import { randomUUID } from 'node:crypto';
import readline from 'node:readline';
import { watchFile, unwatchFile } from 'node:fs';
import { installedPi } from './pi-path.mjs';
import replies from './pi-reply.js';
import sync from './pi-transcript-sync.js';
import dialogs from './pi-ui-dialogs.js';
import components from './pi-ui-component.js';
import images from './pi-images.js';

const options = JSON.parse(Buffer.from(process.env.HUB_PI_WORKER_OPTIONS, 'base64url').toString());
delete process.env.HUB_PI_WORKER_OPTIONS;
const pi = await installedPi();
const factory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
  const services = await pi.createAgentSessionServices({ cwd, agentDir, resourceLoaderOptions: { extensionFactories: pi.builtInExtensions } });
  return { ...await pi.createAgentSessionFromServices({ services, sessionManager, sessionStartEvent }), services, diagnostics: services.diagnostics };
};
const sessionManager = options.sessionFile ? pi.SessionManager.open(options.sessionFile, undefined, options.cwd) : pi.SessionManager.create(options.cwd);
const runtime = await pi.createAgentSessionRuntime(factory, { cwd: options.cwd, agentDir: pi.getAgentDir(), sessionManager });
const ui = new pi.InteractiveMode(runtime, { startupDiagnostics: runtime.diagnostics, modelFallbackMessage: runtime.modelFallbackMessage });
const syncTranscript = sync.createTranscriptSync();
let localUi = false;
const broker = dialogs.createDialogBroker(scheduleUi);
const componentBridge = components.createComponentBridge(ui);
const supportsLocalUi = dialogs.attachPiDialogs(ui, broker, () => localUi);
if (typeof ui.notifyAuthDialog === 'function') {
  const notifyAuthDialog = ui.notifyAuthDialog.bind(ui);
  ui.notifyAuthDialog = (dialog, event) => {
    if (localUi && event.type === 'auth_url' && typeof dialog.showInfo === 'function') {
      return componentBridge.showAuthLink(dialog, event.url, event.instructions);
    }
    return notifyAuthDialog(dialog, event);
  };
}
let uiRevision = 0, lastUiPrompt;
function uiSnapshot() {
  const snapshot = broker.snapshot();
  const prompt = snapshot.prompt ?? componentBridge.snapshot();
  const signature = JSON.stringify(prompt);
  if (signature !== lastUiPrompt) { lastUiPrompt = signature; uiRevision++; }
  return { revision: uiRevision, prompt };
}
const socket = net.connect({ host: '127.0.0.1', port: options.port });
await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
const send = value => socket.write(`${JSON.stringify(value)}\n`);
let scheduled, stateChanged = false, previousUi, unsubscribe, watchedUi;
/* A user ssh'd into the device continues this session from another Pi
   process, which only appends to the transcript file. watchFile polls the
   path (so it survives Pi replacing the file on /new or compaction) and the
   sync adopts external entries promptly, which makes open panes refresh.
   The sync is quiet-time only: a streaming, retrying or compacting turn
   defers it, and the agent_end hook retries once the turn is over. */
let transcriptListener;
function quietSync() {
  void syncTranscript.sync(runtime.session).then(changed => { if (changed) scheduleUi(true); }).catch(() => {});
}
function watchTranscript(file) {
  if (transcriptListener?.file === file) return;
  if (transcriptListener) { try { unwatchFile(transcriptListener.file, transcriptListener.run); } catch {} transcriptListener = undefined; }
  if (!file) return;
  const run = quietSync;
  try {
    watchFile(file, { interval: 1000 }, run);
    transcriptListener = { file, run };
  } catch { transcriptListener = undefined; }
}
const liveTools = new Map();
function scheduleUi(changed = false) {
  stateChanged ||= changed === true;
  if (scheduled) return;
  scheduled = setImmediate(() => {
    scheduled = undefined;
    const uiState = localUi ? uiSnapshot() : undefined;
    const projection = JSON.stringify(uiState ?? null);
    if (projection !== previousUi && uiState) {
      if (Buffer.byteLength(projection) <= 128 * 1024) send({ event: { type: 'ui_changed', ui: uiState } });
      else send({ event: { type: 'session_changed' } });
    }
    if (stateChanged || (!uiState && projection !== previousUi)) send({ event: { type: 'session_changed' } });
    previousUi = projection;
    stateChanged = false;
  });
}
function observeSession(session) {
  unsubscribe?.();
  liveTools.clear();
  unsubscribe = session.subscribe(event => {
    if (event.type === 'tool_execution_update' && !event.parentToolCallId) {
      liveTools.set(event.toolCallId, { role: 'toolResult', toolCallId: event.toolCallId,
        toolName: event.toolName, content: event.partialResult?.content, partial: true });
    } else if (event.type === 'tool_execution_end') liveTools.delete(event.toolCallId);
    else if (event.type === 'agent_end') {
      liveTools.clear();
      quietSync();
      if (replies.isCompletedReply(event)) send({ event: { type: 'reply.completed', session: session.sessionId, completionId: randomUUID() } });
    }
    scheduleUi(true);
  });
  if (watchedUi !== ui.ui && typeof ui.ui?.requestRender === 'function') {
    watchedUi = ui.ui;
    const requestRender = watchedUi.requestRender.bind(watchedUi);
    watchedUi.requestRender = (...args) => { requestRender(...args); scheduleUi(); };
  }
}
send({ token: options.token });
for (const name of ['showStatus', 'showWarning', 'showError']) {
  if (typeof ui[name] !== 'function') continue;
  const original = ui[name].bind(ui);
  ui[name] = (message, ...args) => {
    if (localUi && typeof message === 'string') send({ event: { type: 'extension_ui_request', method: 'notify', message: message.slice(0, 1000) } });
    return original(message, ...args);
  };
}
await ui.init();
const rebindSession = runtime.rebindSession;
runtime.setRebindSession(async session => {
  await rebindSession?.(session);
  observeSession(session);
  syncTranscript.reset(session);
  watchTranscript(session.sessionFile);
  scheduleUi(true);
});
observeSession(runtime.session);
watchTranscript(runtime.session.sessionFile);
void ui.run().catch(() => process.exit(1));
send({ ready: true });
readline.createInterface({ input: socket }).on('line', async line => {
  let request;
  try {
    request = JSON.parse(line);
    const session = runtime.session;
    // Another Pi process (a user ssh'd into the device) may have appended to
    // this transcript since the last call. Adopt those entries before any
    // read so Chat and the next turn see them, and tell subscribers the
    // session changed. While a turn runs or compacts, syncing waits.
    if (request.op === 'state' || request.op === 'messages' || request.op === 'prompt') {
      watchTranscript(session.sessionFile);
      if (await syncTranscript.sync(session)) scheduleUi(true);
    }
    let result;
    switch (request.op) {
      case 'state': result = {
        sessionId: session.sessionId, sessionFile: session.sessionFile, sessionName: session.sessionName,
        sessionVersion: session.sessionManager?.getHeader?.()?.version,
        isStreaming: session.isStreaming, thinkingLevel: session.thinkingLevel,
        steering: [...session.getSteeringMessages()], followUp: [...session.getFollowUpMessages()],
        ui: localUi ? uiSnapshot() : undefined,
        model: session.model ? { provider: session.model.provider, id: session.model.id } : undefined,
      }; break;
      case 'ui_enable': if (!supportsLocalUi) throw Error('Local UI unavailable'); localUi = true; result = uiSnapshot(); scheduleUi(); break;
      case 'ui_native': localUi = false; void broker.handoff(); scheduleUi(); result = {}; break;
      case 'ui_response': {
        if (!localUi) throw Error('Local UI is inactive');
        const accepted = broker.snapshot().prompt ? broker.respond(request.dialogId, request.value)
          : await componentBridge.respond(request.dialogId, request.value);
        if (!accepted) throw Error('Dialog response rejected');
        scheduleUi();
        result = {};
        break;
      }
      case 'messages': {
        try {
          result = images.pageMessages([...session.messages, ...liveTools.values()], request.before, request.maxBytes);
        } catch (error) {
          if (error?.message !== 'Invalid cursor') throw error;
          send({ id: request.id, error: 'Invalid cursor' });
          return;
        }
        break;
      }
      case 'image': result = request.session === session.sessionId ? images.imageChunk(session.messages, request.image, request.offset) : null; break;
      case 'commands': result = [
        ...session.extensionRunner.getRegisteredCommands().map(command => ({ name: command.invocationName, description: command.description, source: 'extension' })),
        ...session.promptTemplates.map(template => ({ name: template.name, description: template.description, source: 'prompt' })),
        ...session.resourceLoader.getSkills().skills.map(skill => ({ name: `skill:${skill.name}`, description: skill.description, source: 'skill' })),
      ]; break;
      case 'models': result = session.modelRuntime.getAvailableSnapshot().map(model => ({ provider: model.provider, id: model.id })); break;
      case 'setModel': {
        const model = session.modelRuntime.getAvailableSnapshot().find(candidate => candidate.provider === request.provider && candidate.id === request.model);
        if (!model) throw Error('Model unavailable');
        await session.setModel(model); scheduleUi(true); result = {}; break;
      }
      case 'abort': {
        if (session.sessionId !== request.session) throw Error('Session unavailable');
        if (session.isStreaming || session.isRetrying) { await session.abort(); scheduleUi(true); }
        result = {}; break;
      }
      case 'prompt': {
        // Native Enter uses steering during a run. Let Pi decide at preflight,
        // since the turn can start or finish while input hooks are running.
        result = await new Promise((resolve, reject) => {
          let acknowledged = false;
          void session.prompt(request.message, {
            streamingBehavior: 'steer',
            preflightResult: disposition => {
              acknowledged = true;
              resolve(disposition === 'started' ? 'accepted' : disposition);
            },
          }).catch(error => {
            if (!acknowledged) reject(error);
            else send({ event: { type: 'extension_error', error: error instanceof Error ? error.message : 'Pi operation unavailable' } });
          });
        });
        scheduleUi(true);
        break;
      }
      default: throw Error('Unsupported operation');
    }
    send({ id: request.id, result });
  } catch { if (request?.id) send({ id: request.id, error: 'Pi operation unavailable' }); }
});
socket.on('close', () => { unsubscribe?.(); broker.close(); ui.stop(); void runtime.dispose().finally(() => process.exit(0)); });
