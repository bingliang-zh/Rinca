// @vitest-environment jsdom
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup } from '@testing-library/react';
import { createElement } from 'react';
import useVoiceInput from './useVoiceInput';

type FakeRecognition = {
  lang: string; continuous: boolean; interimResults: boolean;
  start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; abort: ReturnType<typeof vi.fn>;
  onresult: ((event: unknown) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
};
const instances: FakeRecognition[] = [];
let last: FakeRecognition | null = null;
type Handlers = Record<'onTouchStart' | 'onTouchMove' | 'onTouchEnd' | 'onTouchCancel', (event: never) => void>;
let handlers: Handlers;

class FakeSpeechRecognition {
  lang = ''; continuous = false; interimResults = false;
  start = vi.fn(() => { last = this; });
  stop = vi.fn();
  abort = vi.fn();
  onresult: ((event: unknown) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  constructor() { instances.push(this as unknown as FakeRecognition); }
}

const touch = (identifier: number, clientY: number) => ({ identifier, clientX: 0, clientY });
const startEvent = (y = 200) => ({ touches: [touch(1, y)], changedTouches: [], preventDefault: () => {} });
const moveEvent = (y: number) => ({ touches: [touch(1, y)], changedTouches: [], preventDefault: () => {} });
const endEvent = () => ({ touches: [], changedTouches: [touch(1, 200)], preventDefault: vi.fn() });

function Harness({ onConfirm, enabled = true }: { onConfirm: (text: string) => void; enabled?: boolean }) {
  const voice = useVoiceInput({ enabled, mode: 'touch', lang: 'zh-CN', onConfirm, onTap: () => {} });
  handlers = voice.handlers as unknown as Handlers;
  return createElement('div', {
    'data-phase': voice.phase,
    'data-transcript': voice.transcript,
    'data-hint': voice.hint?.key ?? '',
  });
}

const setup = (onConfirm: (text: string) => void, enabled = true) => {
  const ui = render(createElement(Harness, { onConfirm, enabled }));
  const box = ui.container.firstElementChild as HTMLElement;
  return { box };
};

afterEach(() => {
  cleanup();
  instances.length = 0;
  last = null;
  delete (globalThis as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition;
  vi.useRealTimers();
});

it('leaves the microphone untouched on a quick tap', () => {
  vi.useFakeTimers();
  (globalThis as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition = FakeSpeechRecognition;
  const onConfirm = vi.fn();
  const { box } = setup(onConfirm);
  act(() => { handlers.onTouchStart(startEvent() as never); });
  act(() => { handlers.onTouchEnd(endEvent() as never); });
  act(() => { vi.advanceTimersByTime(1000); });
  expect(instances).toHaveLength(0);
  expect(onConfirm).not.toHaveBeenCalled();
  expect(box.dataset.phase).toBe('idle');
});

it('does not start recognition after dragging before the hold threshold', () => {
  vi.useFakeTimers();
  (globalThis as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition = FakeSpeechRecognition;
  const { box } = setup(vi.fn());
  act(() => { handlers.onTouchStart(startEvent() as never); });
  act(() => { handlers.onTouchMove(moveEvent(150) as never); });
  act(() => { vi.advanceTimersByTime(500); });
  expect(instances).toHaveLength(0);
  expect(box.dataset.phase).toBe('idle');
});

it('arms the overlay on a long press and commits the transcript on release', () => {
  vi.useFakeTimers();
  (globalThis as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition = FakeSpeechRecognition;
  const onConfirm = vi.fn();
  const { box } = setup(onConfirm);
  act(() => { handlers.onTouchStart(startEvent() as never); });
  act(() => { vi.advanceTimersByTime(500); });
  expect(box.dataset.phase).toBe('listening');
  expect(instances[0].lang).toBe('zh-CN');
  act(() => {
    instances[0].onresult?.({ resultIndex: 0, results: [{ 0: { transcript: '布局' }, isFinal: false }, { 0: { transcript: '怎么样' }, isFinal: false }] });
  });
  expect(box.dataset.transcript).toBe('布局怎么样');
  act(() => { handlers.onTouchEnd(endEvent() as never); });
  expect(onConfirm).toHaveBeenCalledWith('布局怎么样');
  expect(instances[0].abort).toHaveBeenCalledTimes(1);
  expect(instances[0].stop).not.toHaveBeenCalled();
  expect(box.dataset.phase).toBe('idle');
  expect(box.dataset.transcript).toBe('');
});

it('final segments accumulate with the interim tail', () => {
  vi.useFakeTimers();
  (globalThis as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition = FakeSpeechRecognition;
  const onConfirm = vi.fn();
  const { box } = setup(onConfirm);
  act(() => { handlers.onTouchStart(startEvent() as never); });
  act(() => { vi.advanceTimersByTime(500); });
  act(() => {
    instances[0].onresult?.({ resultIndex: 0, results: [{ 0: { transcript: '第一句' }, isFinal: true }] });
  });
  act(() => {
    instances[0].onresult?.({ resultIndex: 1, results: [{ 0: { transcript: '第一句' }, isFinal: true }, { 0: { transcript: '第二' }, isFinal: false }] });
  });
  act(() => { handlers.onTouchEnd(endEvent() as never); });
  expect(onConfirm).toHaveBeenCalledWith('第一句 第二');
});

it('swipe up cancels and discards the transcript', () => {
  vi.useFakeTimers();
  (globalThis as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition = FakeSpeechRecognition;
  const onConfirm = vi.fn();
  const { box } = setup(onConfirm);
  act(() => { handlers.onTouchStart(startEvent() as never); });
  act(() => { vi.advanceTimersByTime(500); });
  act(() => { handlers.onTouchMove(moveEvent(140) as never); });
  expect(box.dataset.phase).toBe('cancelled');
  act(() => { handlers.onTouchMove(moveEvent(190) as never); });
  expect(box.dataset.phase).toBe('listening');
  act(() => { handlers.onTouchMove(moveEvent(100) as never); });
  act(() => { handlers.onTouchEnd(endEvent() as never); });
  expect(onConfirm).not.toHaveBeenCalled();
  expect(box.dataset.phase).toBe('idle');
});

it('reports an unsupported browser instead of arming', () => {
  vi.useFakeTimers();
  const onConfirm = vi.fn();
  const { box } = setup(onConfirm);
  act(() => { handlers.onTouchStart(startEvent() as never); });
  act(() => { vi.advanceTimersByTime(500); });
  expect(box.dataset.phase).toBe('idle');
  expect(box.dataset.hint).toBe('fleet.voice_unsupported');
});

it('surfaces a denied microphone as an error hint', () => {
  vi.useFakeTimers();
  (globalThis as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition = FakeSpeechRecognition;
  const onConfirm = vi.fn();
  const { box } = setup(onConfirm);
  act(() => { handlers.onTouchStart(startEvent() as never); });
  act(() => { vi.advanceTimersByTime(500); });
  act(() => { instances[0].onerror?.({ error: 'not-allowed' }); });
  expect(box.dataset.phase).toBe('idle');
  expect(box.dataset.hint).toBe('fleet.voice_denied');
});

it('ignores the gesture while the composer is disabled', () => {
  vi.useFakeTimers();
  (globalThis as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition = FakeSpeechRecognition;
  const onConfirm = vi.fn();
  const { box } = setup(onConfirm, false);
  act(() => { handlers.onTouchStart(startEvent() as never); });
  act(() => { vi.advanceTimersByTime(1000); });
  expect(box.dataset.phase).toBe('idle');
  expect(instances).toHaveLength(0);
});

it('keeps the hint for a silent release out of the draft', async () => {
  (globalThis as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition = FakeSpeechRecognition;
  const onConfirm = vi.fn();
  const { box } = setup(onConfirm);
  act(() => { handlers.onTouchStart(startEvent() as never); });
  await waitFor(() => expect(box.dataset.phase).toBe('listening'), { timeout: 2000 });
  act(() => { handlers.onTouchEnd(endEvent() as never); });
  expect(onConfirm).not.toHaveBeenCalled();
  expect(box.dataset.hint).toBe('fleet.voice_no_speech');
});
