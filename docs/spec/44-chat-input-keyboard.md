# Chat input keyboard behavior

## Scope

This document owns the keyboard behavior of the Chat page's message
textarea. It applies to the primary message composer, not to chat-history
rename fields or other text inputs.

## Send and newline keys

- Pressing `Enter` submits the current message.
- Pressing `Shift+Enter` leaves the message in the textarea and inserts a
  newline using the browser's native textarea behavior.
- `Cmd+Enter` and `Ctrl+Enter` follow the same rule as `Enter`; modifiers do
  not restore the old shortcut-only behavior.
- The Chat page must prevent the browser's default Enter action only when it
  submits, so that `Shift+Enter` can create a newline.
- Enter used to confirm an active IME composition must not submit the message.
  This keeps Chinese, Japanese, and Korean candidate selection usable.
- The existing send button and form-submit behavior remain available.
- What a submit does while an assistant response is in flight (queuing
  and batch flush) is owned by
  [`45-chat-queued-sending.md`](./45-chat-queued-sending.md); this document
  only defines the key handling.
- Empty messages remain subject to the existing send-button and chat-context
  validation; changing the keyboard shortcut must not send an empty message.

The visible placeholder must describe `Enter` as the send key and `Shift +
Enter` as the newline key in both supported languages.
