import { describe, expect, it, vi } from 'vitest';
import { createDraftStore } from './draftStore';

describe('draft store', () => {
  it('notifies subscribers only when the text actually changes', () => {
    const draft = createDraftStore('a');
    const notify = vi.fn();
    draft.subscribe(notify);
    draft.set('a');
    expect(notify).not.toHaveBeenCalled();
    draft.set('ab');
    expect(notify).toHaveBeenCalledTimes(1);
    draft.set('');
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('clears only the exact text a send covered', () => {
    // A confirmed send clears the draft it sent. Text typed while the send was
    // in flight is a newer draft and must survive the clear.
    const draft = createDraftStore('sent text');
    draft.set('sent text extra typed during the send');
    draft.clearIf('sent text');
    expect(draft.get()).toBe('sent text extra typed during the send');
    draft.set('sent text');
    draft.clearIf('sent text');
    expect(draft.get()).toBe('');
  });

  it('stops notifying after the subscriber leaves', () => {
    const draft = createDraftStore();
    const notify = vi.fn();
    const unsubscribe = draft.subscribe(notify);
    unsubscribe();
    draft.set('typed');
    expect(notify).not.toHaveBeenCalled();
    expect(draft.get()).toBe('typed');
  });
});
