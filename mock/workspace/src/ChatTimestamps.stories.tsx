import { useEffect, useState } from 'react';
import { waitFor } from 'storybook/test';
import { captureInRunner, capturePage, one, underRunner, withAppearance } from './acceptance';
import ChatRichView from '../../../web/app/src/fleet/views/ChatRich';
import { useLang, LangProvider, type Lang } from '../../../web/app/src/i18n/i18n';
import { createDraftStore } from '../../../web/app/src/fleet/views/draftStore';
import chatStyles from '../../../web/app/src/Chat.module.css';

/* Per-message clocks in the fleet chat renderer, walked in one story.

   The fixture pins one wall-clock anchor for all captures: minutes-ago
   messages are same-day and render as 24-hour HH:mm only; the days-ago pair
   falls on another day and carries a short locale-formatted date too. Day
   boundaries fall on a centered Today/Yesterday/date divider in the app
   language. One play() walks the axes that actually differ (locale and
   width never cross), and each step captures dark and light through the
   shared withAppearance helper:
   - en-US, normal width: user bubbles right, assistant left, en labels.
   - zh-CN, wide pane: past the 900px container query every message
     left-aligns, and every label renders through the zh locale.
   setLang writes the shared language channel, so the walkthrough hands it
   back to English on the way out; the pixel suite also resets it in its
   global beforeEach and the preview decorator pins the same default. */

type Walk = { setLang: (lang: Lang) => void; setWidth: (width: number) => void };

/* Fixed anchor: the goldens must not depend on when the suite runs, and a
   live clock would flip a same-day HH:mm into a dated label whenever a
   capture crosses local midnight, and a Today divider into a plain date.
   The anchor is a Monday in June; the +3h and +80h stamps keep same-day /
   other-day and Today / dated-divider cases stable in the suite's pinned
   visual timezone (Asia/Shanghai). */
const ANCHOR = Date.parse('2026-06-15T15:00:00+08:00');
const realNow = Date.now.bind(Date);

function TimedPreview({ walk }: { walk: { current: Walk | null } }) {
  const { setLang } = useLang();
  const [width, setWidth] = useState(720);
  useEffect(() => {
    walk.current = { setLang, setWidth };
    // Debug/automation handle: drive the same walkthrough from a console or a
    // screenshot script without reaching into the story module.
    (window as unknown as { __chatTimestampsWalk?: Walk }).__chatTimestampsWalk = walk.current;
    return () => {
      walk.current = null;
      delete (window as unknown as { __chatTimestampsWalk?: Walk }).__chatTimestampsWalk;
    };
  }, [walk, setLang]);
  const hours = (n: number) => ANCHOR - n * 3600 * 1000;
  return <div data-chat-timestamps className={chatStyles.root}
    style={{ width, height: 480, maxWidth: '100%', containerType: 'inline-size' }}>
    <ChatRichView session="preview" draft={createDraftStore()} send={() => {}} busy={false}
      error="" notice="" commands={[]} hasOlder={false} loadOlder={() => {}}
      messages={[
        { id: '1', role: 'user', text: 'Can you review this change?', timestamp: hours(3) },
        { id: '2', role: 'assistant', text: 'I found one issue: the retry can run twice if the connection drops mid-request.', model: 'gpt-6.2-sol', thinkingLevel: 'high', e2eMs: 4820, timestamp: hours(3), endTime: hours(3) + 4820 },
        { id: '3', role: 'user', text: 'And last week’s deploy?', timestamp: hours(80) },
        { id: '4', role: 'assistant', text: 'It shipped Thursday with no rollbacks.', model: 'gpt-6.2-sol', thinkingLevel: 'high', e2eMs: 3110, timestamp: hours(80), endTime: hours(80) + 3110 },
      ]} />
  </div>;
}

export default { title: 'App/Fleet/Chat/Message Timestamps' };

/* One story tree per run, so a module-level handle is enough to bridge the
   render-local setters into play(). */
const walkHolder: { current: Walk | null } = { current: null };

export const Walkthrough = {
  render: () => {
    /* The transcript compares each stamp against the wall clock during the
       very first render, so the pin has to hold from mount; play restores
       it on the way out. */
    Date.now = () => ANCHOR;
    return <LangProvider><TimedPreview walk={walkHolder} /></LangProvider>;
  },
  tags: ['test'],
  play: async () => {
    try {
      const walk = await waitFor(() => {
        if (!walkHolder.current) throw new Error('walk handle not mounted');
        return walkHolder.current;
      });
      /* Outside the pixel runner the walkthrough is driven externally (manual
         review, screenshot scripts) through the window handle, so play must
         not mutate language, width or appearance on its own. The clock stays
         pinned either way so every capture matches the goldens. */
      if (!underRunner) return;
      await capturePage();
      walk.setLang('en'); walk.setWidth(720);
      await waitFor(() => { if (one('[data-chat-day]').textContent !== 'Today') throw new Error('waiting for the en transcript'); });
      await captureInRunner('[data-chat-timestamps]', 'en-normal-dark');
      await withAppearance('light', () => captureInRunner('[data-chat-timestamps]', 'en-normal-light'));
      walk.setLang('zh'); walk.setWidth(1000);
      await waitFor(() => { if (one('[data-chat-day]').textContent !== '今天') throw new Error('waiting for the zh labels'); });
      await waitFor(() => { if (one<HTMLElement>('[data-agent-message="user"]').getBoundingClientRect().left > 20) throw new Error('waiting for the wide left-aligned layout'); });
      await captureInRunner('[data-chat-timestamps]', 'zh-wide-dark');
      await withAppearance('light', () => captureInRunner('[data-chat-timestamps]', 'zh-wide-light'));
      walk.setLang('en');
    } finally {
      Date.now = realNow;
    }
  },
};
