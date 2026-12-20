import { describe, expect, it, vi } from 'vitest';
import { formatBrowserLocalDateTime, formatChatMessageTime } from './dateTime';
describe('formatBrowserLocalDateTime', () => {
  it.each(['en', 'zh'] as const)('uses the %s locale without overriding the browser time zone', (lang) => {
    const timestamp = Date.UTC(2026, 7, 18, 17, 56, 12);
    const expected = new Intl.DateTimeFormat(lang === 'zh' ? 'zh-CN' : 'en-US', {
      dateStyle: 'medium',
      timeStyle: 'medium',
    }).format(new Date(timestamp));
    expect(formatBrowserLocalDateTime(timestamp, lang)).toBe(expected);
  });
  it('renders a 24-hour clock when hour12 is false', () => {
    const timestamp = Date.UTC(2026, 7, 18, 17, 56, 12);
    const actual = formatBrowserLocalDateTime(timestamp, 'en', { hour12: false });
    const expected = new Intl.DateTimeFormat('en-US', {
      dateStyle: 'medium',
      timeStyle: 'medium',
      hour12: false,
    }).format(new Date(timestamp));
    expect(actual).toBe(expected);
    expect(actual).not.toMatch(/[AP]M/i);
  });
});

describe('formatChatMessageTime', () => {
  it('renders same-day times as 24-hour HH:mm without a date', () => {
    // Pin "now" to local 2026-08-18 18:00 so any time zone sees same-day.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 7, 18, 18, 0, 0));
    try {
      for (const lang of ['en', 'zh'] as const) {
        const sameDay = formatChatMessageTime(new Date(2026, 7, 18, 9, 5).getTime(), lang);
        expect(sameDay).toBe('09:05');
      }
    } finally { vi.useRealTimers(); }
  });
  it('adds a short local date for timestamps on another day', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 7, 18, 18, 0, 0));
    try {
      const day = new Intl.DateTimeFormat('en-US', { dateStyle: 'short' }).format(new Date(2026, 7, 2, 23, 59));
      expect(formatChatMessageTime(new Date(2026, 7, 2, 23, 59).getTime(), 'en')).toBe(`${day} 23:59`);
    } finally { vi.useRealTimers(); }
  });
});
