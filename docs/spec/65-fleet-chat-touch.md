# Fleet chat touch and voice input

## Scope

This document owns touch selection of models and Pi dialog answers, and
voice input on the shared Fleet chat composer.

Boundaries:

- `44-chat-input-keyboard.md` owns the physical keyboard behavior of the
  Chat composer; this document adds pointer/touch behavior and must not
  change any key binding.
- `61-hub-device-gateway.md` and the Pi RPC specs own the device-gateway
  transport; this document only defines when the browser asks Pi for
  browser-rendered dialogs (`ui.enable`).
- Storybook acceptance stories are governed by the repo Storybook policy;
  this document names the states those stories must capture.

## Touch model and Pi dialog selection

### Problem

- The Fleet chat pane has a Rich mode and a TUI mode. In TUI mode a real
  Pi terminal renders inside the pane, and commands such as `/model`
  render their selection lists inside that terminal. Selection assumes
  arrow keys, which the iOS software keyboard does not offer.
- The command palette of the composer completes command names only; the
  arguments (for example the model list) come from the agent side.

### Target behavior

- A coarse-pointer device (`pointer: coarse` media query; desktop
  browsers with a touchscreen attached keep the fine-pointer behavior)
  that opens a TUI chat pane on a Pi session switches that session to
  browser-rendered Pi dialogs: the pane calls the gateway's
  `ui.enable` operation once per attach and reads the prompt from the UI
  events of the pane's single shared session change stream (spec 64)
  for the lifetime of the pane — it does not open a second subscription.
  Leaving the mode, the pointer class or the pane clears the overlay.
- While such a pane shows a Pi dialog or component prompt, the pane
  renders the existing `PiLocalDialog` / `PiComponentDialog` as an
  overlay above the terminal. Options are tapped, not arrowed. A failed
  response keeps the dialog open with the existing error text.
- On coarse-pointer devices (`pointer: coarse`), every Pi dialog or
  component prompt works without a hardware keyboard:
  - Option-list dialogs (`PiLocalDialog`, `CommandMenu`, and
    `PiComponentDialog` with `options`) keep direct tap selection and
    add a Cancel (`Escape`) button.
  - Raw-text `PiComponentDialog` prompts (no `options`, non-auth — e.g.
    `/model`, `/thinking`, `/settings`, `/tree`, `/session`, and custom
    extension TUI components) render a thin single-row horizontally
    scrollable terminal accessory strip (`32px` height) with Confirm
    (`Enter`), Up (`ArrowUp`), Down (`ArrowDown`), Cancel (`Escape`),
    Input toggle, `Tab`, Left (`ArrowLeft`), Right (`ArrowRight`), and
    Backspace (`Del`).
  - Toggling Input reveals a single-line borderless text input right
    above the strip (submitting `query:` for search components or
    `text:` for generic components).
  - Fine-pointer devices do not render these touch controls and keep
    their existing keyboard-only minimal surface.
- The terminal stays the transcript of record: Pi no longer renders the
  selector inside the terminal once `ui.enable` is active, and the pane
  must not block terminal input while a dialog is open.
- Switching the pane back to Rich mode keeps the existing Rich-mode
  behavior (dialogs render in the composer actions area).
- Devices with a fine pointer keep the native in-terminal selector in
  TUI mode; no `ui.enable` is sent from TUI panes on those devices.

## Composer voice input

### Touch gesture

- The whole composer box is the trigger. The gesture exists only on
  coarse-pointer devices, and only while the composer is enabled and
  not waiting: a single-finger tap shorter than the arm delay (~450 ms)
  focuses the textarea synchronously on touch release, so the iPad software
  keyboard can open. A tap never starts speech recognition or requests the
  microphone, including the first tap after recording. A drag or cancelled
  touch before the arm delay does not start recognition or focus the editor.
- Pressing and holding past the arm delay starts browser speech recognition.
  When it starts, the composer is covered by a recording overlay and the
  textarea is blurred so the software keyboard closes.
- Moving the finger up by more than ~48 px switches the overlay to its
  cancel state; moving back down restores the recording state.
- Releasing in recording state confirms the input: the recognized text
  is inserted into the composer (appended after the current draft, or
  replacing an empty draft). Leave the textarea unfocused when recording
  ends; the next tap focuses it within its own touch gesture to open the
  software keyboard. The message is not sent automatically.
- Releasing in the cancel state discards the recognized text and closes
  the overlay.
- The overlay shows a pulsing microphone with two radiating rings, the
  live transcript (or a localized "listening" placeholder while
  empty), and a one-line gesture hint ("release to confirm · swipe up
  to cancel"; "release to cancel" in the cancel state). The cancel
  state tints the overlay with the error color.
- Transient hints (unsupported browser, denied microphone, no speech
  detected, recognition failure) appear as a small toast above the
  composer and disappear after ~2.5 s; they never block typing.

### Desktop controls

- On fine-pointer devices, the shared composer (Rich and the text-based
  TUI renderer, not the native Pi terminal) shows a microphone button while
  enabled and not waiting. A click or native keyboard activation starts
  dictation immediately, without a hold. The textarea is not a voice trigger.
- The shared recording overlay shows the live transcript. The microphone
  button becomes a stop button; stopping appends the best transcript to
  the current draft without sending, and returns focus to the textarea.
  A separate Cancel button discards the transcript and returns focus to
  the textarea. Neither control changes chat key bindings.
- Disabling or hiding the composer, entering waiting state, changing input
  mode (touch vs. desktop), or unmounting it discards active dictation.

### Recognition

- The composer uses the Web Speech API
  (`SpeechRecognition` / `webkitSpeechRecognition`) with
  `continuous` and `interimResults` enabled and the recognition
  language following the app language (`zh-CN` / `en-US`).
- The best transcript so far (final segments plus the latest interim
  result) is what release (touch) or Stop (desktop) commits; the hook
  does not wait for a final flush.
- Attempt dictation whenever the browser exposes the Web Speech API,
  without an app-level secure-context check. The browser still enforces
  microphone access and any secure-context requirements. If the API is
  unavailable or fails to start synchronously, show the unsupported hint;
  permission and capture errors use the same hint channel.
- After a touch hold, commit the best transcript already received and abort
  the capture rather than waiting for more audio or a final flush. The first
  qualifying hold may trigger the platform microphone prompt.

## Storybook acceptance

- One walkthrough story drives a single real pane through every step and
  captures one golden image per step: the untouched pane, a focused
  draft after a quick tap, the voice overlay (recording, cancelled,
  confirmed), a typed edit after tapping again, the TUI `/model` dialog,
  and the pane after the choice is applied. It also pins two rendering fixes:
  an empty Pi startup block no longer paints a blank bar above the
  transcript, and an empty Pi session shows the empty-state hint instead
  of a void.
- A fine-pointer walkthrough captures the real Rich pane with its
  microphone button, the active recording controls and transcript, and the
  confirmed but unsent draft.

## Copy on touch devices

- The composer placeholder names the gesture instead of only the command
  palette: `Ask the agent…  ( hold to talk )` in Rich mode and
  `Message…  ( hold to talk )` in TUI.
- The empty-state hint carries the longer form, because it has a full
  line to wrap: "Nothing here yet. Hold the input below to talk, or
  type — / for commands."
- Fine-pointer devices keep the existing composer placeholder and empty-state
  copy; the desktop buttons provide their own localized labels.
