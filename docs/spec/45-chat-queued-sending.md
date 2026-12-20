# Chat queued sending while waiting

## Scope

This document owns the Chat composer's submit behavior while an
assistant response is in flight: what a submit does during the wait,
how queued messages are sent, and when the queue is cleared.

Boundaries:

- `44-chat-input-keyboard.md` owns the Enter/newline key rules; this
  document only defines what a "submit" that arrives during the wait
  does.
- `40-web-admin-clients.md` owns the stateless wire-transport rule
  (the full visible transcript is re-sent on every turn); this document
  references that rule and adds the wire-safety rule for consecutive
  user messages.
- The mode rules of spec 22 (Default = Pi web-search agent, Custom =
  provider-native dispatcher) are unchanged; this document only defines
  how a queued batch travels through each route.

## Current behavior

- While an assistant response is in flight, the message textarea is
  disabled, so the user cannot type or submit during the wait.
- A submit arriving while busy is ignored by the chat context
  (`send` returns early while `busy` is true).

## Target behavior

### Composer stays active

- While an assistant response is in flight, the message textarea must
  remain enabled. The composer keeps only the pre-existing disabled
  state for "config/model list not loaded yet".
- The image attachment controls stay available during the wait whenever
  the selected model and endpoint advertise image input. Choosing an
  image never changes the conversation mode; attachments accumulated
  during the wait travel with the next queued submit in either mode.
- The in-flight response keeps the existing Stop button; the primary
  send button is hidden during the wait, exactly as today. The prompt
  offered by Stop (see queue lifecycle) is presented as the standard
  app modal (`.overlay` + `.modal`) with localized copy.

### Queuing submits during the wait

- A submit that arrives while a response is in flight — the Enter key
  per `44-chat-input-keyboard.md`, which is the only reachable submit
  entry point because the send button is replaced by Stop — does not
  send immediately. It creates one queued message consisting of the
  composed text (trimmed) plus any pending draft attachments.
- Queuing reuses the existing empty-message validation: a submit with
  no text and no attachments never creates a queue entry.
- After a message is queued, the draft and draft attachments are
  cleared exactly like a normal send.
- While the queue is non-empty, the composer shows a small pending
  indicator with the queued message count; the indicator is gone when
  the queue is empty. Both `en` and `zh` copies are required.

### Flushing the queue

- The queue is flushed when the in-flight response ends through
  successful completion or failure (Stop has its own flow below). On
  a flush, every queued message is appended to the visible transcript
  as its own user turn (in submit order) and the transcript is sent
  upstream as a single request; the model returns one assistant
  response for the whole batch.
- The flushed round runs through the same routing rules as a manual
  submit (eligibility re-checked at flush time, and it uses the control
  values as they read at flush time):
  - **Custom mode** — one native request with the full visible
    transcript as it stands once the in-flight round has settled
    (including any partial assistant content kept by a failure or
    Stop), plus the queued user turns. Queued attachments travel with
    the batch and their image parts are preserved on the wire (see the
    wire-safety rule below).
  - **Default mode** — one agent turn sent against the settled
    transcript's retained completed tail (with the committed context
    checkpoint unchanged). The queued texts and image attachments are
    ordered into one text-first `input` part list: all queued texts are
    joined with newlines in submit order, followed by all queued images
    in submit order. Image parts are never stripped.
- The flushed round uses the reasoning effort, endpoint, and transcript
  state current at flush time, and the API key last passed to a chat
  submit.
- The flush reads the settled transcript from the committed session
  state (it runs as an effect after the round's settle render), never
  from the composer draft; a flush never touches the live draft.
- A flush that would occur while no model is selected does not send
  and must not drop the queue; the queue is flushed as soon as a model
  is available again.

### Wire-safety for consecutive user turns (Custom mode)

- A batch flush can place two or more user-role messages back to back
  in the transcript. Upstream surfaces must not receive consecutive
  same-role messages — the Claude `/messages` API rejects them — even
  though the visible transcript keeps each queued message as a
  separate bubble.
- When building the wire payload, therefore, consecutive user-role
  messages are merged into a single user message: text parts are
  joined with a newline, image parts are kept in order. If the merge
  result contains text parts only, the message is sent as a plain
  string.
- The merge only ever affects the wire payload. The visible
  transcript, persistence to local history (which stores role/content
  pairs), and every normal (non-batch) request are unchanged.
- Default mode has no such constraint: the batch is a single
  agent-turn `input`, so there are never consecutive user turns on the
  wire.

### Round semantics for a flushed batch

- A flushed batch is one round with its own failure semantics, exactly
  like a manual submit:
  - **Default mode** — an aborted or failed round rolls back every
    turn the round added (the batched user turns and the assistant
    turn) and never commits a staged checkpoint; partial agent text is
    never added to history.
  - **Custom mode** — failed or stopped turns keep their partial
    assistant content and persist.
- Default-mode Retry reads the failed submitted messages, not the composer
  or later queued messages. The failed-message snapshot, image-only Retry,
  draft isolation, and Continue in Custom follow the failure contract in
  [spec 22](22-target-web-search-adapter.md#chat-user-experience).
- Custom-mode rollback before any assistant content retains the existing
  manual-text restoration behavior; queue-only rollback leaves the live
  draft untouched.

### Pi reply notification

A successful Pi (Default mode) round plays the [shared reply cue](64-agent-workspace-views.md#pi-reply-notifications) and briefly highlights the Chat panel. No cue is triggered by deltas, Custom/provider-native rounds, errors, Stop, history restore, or queue transitions alone. Chat has no workspace badge. The panel highlight ends automatically or on interaction.

### Queue lifecycle

- The queue is conversation-scoped intent. Starting a new chat or
  loading a history session clears any pending queue, in addition to
  the existing abort/save behavior for the in-flight session.
- Stopping a running response does not clear the queue. When the
  queue is empty, the stop settles silently. When the queue is
  non-empty, a confirmation prompt is shown offering two choices: send
  the queued messages now (flush) or discard them. Nothing is flushed
  or dropped until the user chooses. "Send now" applies the flush rule
  above to the (possibly partial) transcript; "Discard" clears the
  queue.
- If a stale queue exists while idle (a previous flush was skipped for
  lack of a model), the next manual submit sends the queued messages
  first and the new message after, in a single round.
