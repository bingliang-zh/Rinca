/**
 * 24-hour local date-time formatting for tables and data views.
 * DESIGN §8: times render as 24h via a shared formatter (no AM/PM locale
 * strings in tables). `timeZone` is deliberately omitted so Intl uses the
 * browser's zone; `hour12: false` forces the 24-hour clock.
 */
let cachedFormatter: Intl.DateTimeFormat | undefined;

export function formatLocalDateTime24(value: number | string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  cachedFormatter ??= new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'medium',
    hour12: false,
  });
  return cachedFormatter.format(date);
}
