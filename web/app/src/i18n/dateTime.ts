import type { Lang } from './i18n';

const APP_LOCALE: Record<Lang, string> = {
  en: 'en-US',
  zh: 'zh-CN',
};

/**
 * Format a timestamp in the browser's local time zone and the app's selected
 * language. Deliberately omit `timeZone`: Intl then uses the browser's zone.
 * Pass `hour12: false` for a 24-hour clock (en-US medium time is 12-hour by
 * default).
 */
export function formatBrowserLocalDateTime(
  value: number | string | Date,
  lang: Lang,
  options?: { hour12?: boolean },
): string {
  return new Intl.DateTimeFormat(APP_LOCALE[lang], {
    dateStyle: 'medium',
    timeStyle: 'medium',
    ...(options?.hour12 !== undefined ? { hour12: options.hour12 } : {}),
  }).format(new Date(value));
}

/** Short month+day label in the browser's local timezone (chart axis ticks). */
export function formatBrowserLocalShortDate(value: number | string | Date, lang: Lang): string {
  return new Intl.DateTimeFormat(APP_LOCALE[lang], { month: 'short', day: 'numeric' }).format(new Date(value));
}

/** Local-calendar day equality in the browser zone (chat day dividers). */
export function isSameLocalDay(value: number, other: number | Date): boolean {
  const a = new Date(value), b = new Date(other);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * Chat-message clock label in the browser's local zone, Telegram-style:
 * a same-day timestamp renders as 24-hour `HH:mm`; any other day carries
 * a short local date as well. The full local date-time belongs in the
 * hover tooltip via formatBrowserLocalDateTime. Shared by user bubbles
 * and assistant replies.
 */
export function formatChatMessageTime(value: number, lang: Lang): string {
  const date = new Date(value);
  const time = new Intl.DateTimeFormat(APP_LOCALE[lang], {
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date);
  if (isSameLocalDay(value, Date.now())) return time;
  const day = new Intl.DateTimeFormat(APP_LOCALE[lang], { dateStyle: 'short' }).format(date);
  return `${day} ${time}`;
}

/** Day-of-week/month label above a message group (chat day divider). */
export function formatChatDayDate(value: number, lang: Lang): string {
  return new Intl.DateTimeFormat(APP_LOCALE[lang], { dateStyle: 'medium' }).format(new Date(value));
}
