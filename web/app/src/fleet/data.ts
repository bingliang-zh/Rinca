import { formatBrowserLocalShortDate } from '../i18n/dateTime';
import dict from '../i18n/dict.json';
import type { Lang } from '../i18n/i18n';

/* What a pane can show. Everything a pane renders comes from the hub; this
   file holds no sample rows. */
export type PaneView = 'devices' | 'kanban' | 'sessions' | 'rich' | 'tui';

export const VIEWS: Record<PaneView, { label: string }> = {
  devices: { label: 'fleet.devices' },
  kanban: { label: 'fleet.kanban' },
  sessions: { label: 'fleet.sessions' },
  rich: { label: 'fleet.chat_rich' },
  tui: { label: 'fleet.chat_tui' },
};
/* A stored tree from before the settings pane became the devices page still
   names the old view; it reads as the new one rather than falling back to a
   chat pane. */
export const VIEW_ALIASES: Record<string, PaneView> = { settings: 'devices' };
export const isChat = (v: PaneView): boolean => v === 'rich' || v === 'tui';
export const clamp = (x: number, a: number, b: number): number => Math.min(b, Math.max(a, x));

/* Optimistic board reorder mirroring the device's kanban.move semantics
 * (spec 66): the card lands directly before `before`, or at the end when
 * `before` is null. Only the two judgment columns accept drops. */
export function moveCard(ids: string[], id: string, before: string | null): string[] {
  const rest = ids.filter(entry => entry !== id);
  if (before === id) return ids;
  const at = before === null ? rest.length : rest.indexOf(before);
  if (at < 0) return ids;
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

/* Short elapsed time for a row. Older than a week reads as a date in the app's
   language, because a "12d" figure says nothing actionable about a session. */
export function ago(ms: number, lang?: Lang) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const seconds = Math.max(0, (Date.now() - ms) / 1000);
  const text = (key: 'fleet.just_now' | 'fleet.minutes_ago' | 'fleet.hours_ago' | 'fleet.days_ago', count?: number) => {
    let out = dict[key][lang ?? 'en'] ?? dict[key].en;
    if (count !== undefined) out = out.replace('{count}', String(count));
    return out;
  };
  if (seconds < 60) return text('fleet.just_now');
  if (seconds < 3600) return text('fleet.minutes_ago', Math.floor(seconds / 60));
  if (seconds < 86_400) return text('fleet.hours_ago', Math.floor(seconds / 3600));
  if (seconds < 7 * 86_400) return text('fleet.days_ago', Math.floor(seconds / 86_400));
  return formatBrowserLocalShortDate(ms, lang ?? 'en');
}
