const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { lint } = require('./lint-browser-local-time.cjs');

function withFixture(files, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-proxy-hub-browser-time-'));
  try {
    for (const [relativePath, contents] of Object.entries(files)) {
      const file = path.join(root, relativePath);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, contents);
    }
    run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const validFormatter = `
  export function formatBrowserLocalDateTime(value, lang) {
    return new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(value));
  }
`;

test('rejects direct Date locale formatting in app components', () => {
  withFixture({
    'i18n/dateTime.ts': validFormatter,
    'UsageTab.tsx': `
      const createdAt = new Date(0);
      export const value = createdAt.toLocaleString();
    `,
  }, (root) => {
    const result = lint(root);
    assert.equal(result.bad, 1);
    assert.match(result.offenders[0].message, /formatBrowserLocalDateTime/);
  });
});

test('rejects a hard-coded timeZone in the shared formatter', () => {
  withFixture({
    'i18n/dateTime.ts': `
      export function formatBrowserLocalDateTime(value, lang) {
        return new Intl.DateTimeFormat(lang, { timeZone: 'UTC' }).format(new Date(value));
      }
    `,
  }, (root) => {
    const result = lint(root);
    assert.equal(result.bad, 1);
    assert.match(result.offenders[0].message, /browser local zone/);
  });
});

test('allows the shared formatter and numeric locale formatting', () => {
  withFixture({
    'i18n/dateTime.ts': validFormatter,
    'UsageTab.tsx': `
      import { formatBrowserLocalDateTime } from './i18n/dateTime';
      export const time = formatBrowserLocalDateTime(0, 'en');
      export const requests = (1000).toLocaleString();
    `,
  }, (root) => {
    assert.equal(lint(root).bad, 0);
  });
});
