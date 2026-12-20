import { expect, it } from 'vitest';
import { anchorTranscript, type TranscriptAnchor } from './useTranscriptScroll';

const seen = (first: string, top = 1234, height = 4000, bottom = false): TranscriptAnchor =>
  ({ session: 's', first, height, top, bottom });
const bottomOf = (height: number, client = 1000) => height - client;

it('anchors to the bottom for a fresh session or pane', () => {
  expect(anchorTranscript(null, 's', '0', 8000, 1000, false)).toBe(bottomOf(8000));
  expect(anchorTranscript(seen('10'), 'other', '0', 8000, 1000, false)).toBe(bottomOf(8000));
});

it('keeps an anchored prepend in place: the reader keeps looking at the same message', () => {
  // An older page appeared above the anchored first message; the viewport must
  // move down by exactly the added height so nothing shifts under the reader.
  expect(anchorTranscript(seen('10', 0, 4000), 's', '0', 8000, 1000, false)).toBe(4000);
  expect(anchorTranscript(seen('10', 1234, 4000), 's', '0', 8000, 1000, false)).toBe(1234 + 4000);
});

it('anchors to the bottom when the window was replaced: the anchored message is gone', () => {
  // A compaction or cursor heal replaced the whole window. Re-anchoring with
  // the prepend math (the old fallback) parked the reader a page into a
  // still-pageable transcript — it looked like the beginning but was not.
  expect(anchorTranscript(seen('10', 1234, 4000), 's', '0', 8000, 1000, true)).toBe(bottomOf(8000));
});

it('anchors to the bottom when the reader was at the bottom, even as content grows', () => {
  expect(anchorTranscript(seen('10', 3000, 4000, true), 's', '10', 8000, 1000, false)).toBe(bottomOf(8000));
});

it('keeps the viewport when the first message stays, even as content grows below it', () => {
  // The DOM already holds the scroll position when content grows beneath the
  // viewport; the hook must not move it.
  expect(anchorTranscript(seen('10', 1234, 4000), 's', '10', 8000, 1000, false)).toBe(1234);
});

it('keeps the position when nothing above or around the viewport changed', () => {
  expect(anchorTranscript(seen('10', 1234, 4000), 's', '10', 4000, 1000, false)).toBe(1234);
});

it('never leaves the scrollable range', () => {
  expect(anchorTranscript(seen('10', 100, 4000), 's', '10', 4000, 120, false)).toBe(100);
  expect(anchorTranscript(seen('10', 3900, 4000), 's', '10', 4000, 120, false)).toBe(4000 - 120);
});
