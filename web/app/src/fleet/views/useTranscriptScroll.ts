import { useLayoutEffect, useRef } from 'react';
import type { AgentMessage } from '../../harness/api';

/** What the transcript looked like the last time the reader or the content
    moved: the session, the first rendered message (with its page-slice offset,
    so a re-sliced copy counts as changed), and the viewport geometry. */
export type TranscriptAnchor = { session: string | null; first: string; height: number; top: number; bottom: boolean };

/** Where the scroll position belongs after a re-render.

    A session swap or a reader pinned to the bottom rides the bottom. Older
    content appearing above the anchored first message must not shift what the
    reader looks at, so the position moves down by exactly the added height.
    When the whole window was replaced — the message the view was anchored to
    is gone, e.g. after a compaction or a healed pagination cursor — there is
    nothing left to anchor to and the transcript belongs at its end: parking
    the reader at the old offset instead shows a few messages that look like
    the beginning of a still-pageable log but are not. */
export function anchorTranscript(old: TranscriptAnchor | null, session: string | null, first: string,
  height: number, client: number, replaced: boolean): number {
  const bottom = Math.max(0, height - client);
  if (!old || old.session !== session || old.bottom) return bottom;
  if (old.first === first) return Math.min(Math.max(0, old.top), bottom);
  if (replaced) return bottom;
  return Math.min(Math.max(0, old.top + height - old.height), bottom);
}

export function useTranscriptScroll(session: string | null, messages: AgentMessage[], loadOlder: () => void, hasOlder: boolean) {
  const ref = useRef<HTMLDivElement | null>(null);
  const previous = useRef<TranscriptAnchor | null>(null);
  const first = messages.length ? `${messages[0].id}:${messages[0].start ?? 0}` : '';
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const old = previous.current;
    // A message id survives a re-slice of the same message, which the prepend
    // branch in anchorTranscript handles correctly; an id that vanished from
    // the list means the window was rebuilt under the reader.
    const replaced = !!old && old.session === session && !!old.first
      && !messages.some(message => old.first.startsWith(`${message.id}:`));
    element.scrollTop = anchorTranscript(old, session, first, element.scrollHeight, element.clientHeight, replaced);
    previous.current = { session, first, height: element.scrollHeight, top: element.scrollTop, bottom: element.scrollHeight - element.clientHeight - element.scrollTop < 40 };
  }, [session, messages, first]);
  // Moving a pane reorders the workspace's keyed children, and re-inserting a
  // scrolled container resets it to the top without a scroll event and without
  // touching the transcript, so the effect above never sees the change and the
  // reader is stranded at the beginning of the log. When the anchor still
  // describes exactly this content but the container sits at the top on its
  // own, put the reader back where the anchor says they were.
  useLayoutEffect(() => {
    const element = ref.current, anchor = previous.current;
    if (!element || !anchor || anchor.session !== session || anchor.first !== first
        || anchor.top === 0 || element.scrollTop !== 0
        || anchor.height !== element.scrollHeight) return;
    element.scrollTop = Math.min(anchor.top, Math.max(0, element.scrollHeight - element.clientHeight));
  });
  const onScroll = () => {
    const element = ref.current;
    if (!element) return;
    previous.current = { session, first, height: element.scrollHeight, top: element.scrollTop, bottom: element.scrollHeight - element.clientHeight - element.scrollTop < 40 };
    if (element.scrollTop < 80 && hasOlder) loadOlder();
  };
  return { ref, onScroll };
}
