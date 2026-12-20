import { describe, expect, it } from 'vitest';
import { markReply, reconcileReplies, type PaneBindings } from './replyTargets';

const binding = { device: 'device-a', session: 'session-1' };
const panes: PaneBindings = new Map([
  ['one', new Map([['p1', binding], ['p2', { ...binding, device: 'device-b' }]])],
  ['two', new Map([['p3', binding]])],
]);
const event = { ...binding, id: 'reply-1', at: 123 };

describe('Fleet reply attention', () => {
  it('marks matching panes in each opened workspace, not another device', () => {
    const attention = markReply(new Map(), panes, event);
    expect([...attention.get('one')!.keys()]).toEqual(['p1']);
    expect([...attention.get('two')!.keys()]).toEqual(['p3']);
  });

  it('preserves other workspaces but retires marks when a pane changes sessions', () => {
    const attention = markReply(new Map(), panes, event);
    const remaining = reconcileReplies(attention, 'one', new Map([['p1', { ...binding, session: 'replacement' }]]));
    expect([...remaining.keys()]).toEqual(['two']);
  });
});
