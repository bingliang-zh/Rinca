const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { lint, lintDictionary } = require('./lint-i18n.cjs');

test('reports untranslated + create, incomplete entries and unreviewed matching values', () => {
  const entries = { create: { en: '+ create', zh: '+ CREATE' }, missing: { en: 'Save' },
    empty: { en: 'Cancel', zh: ' ' }, product: { en: 'Pi', zh: 'Pi' } };
  const errors = lintDictionary(entries, { product: 'Pi' });
  assert.deepEqual(errors.map(item => item.key), ['create', 'missing', 'empty']);
  assert.equal(lintDictionary({ product: { en: 'Pi 2', zh: 'Pi 2' } }, { product: 'Pi' }).length, 1);
});

test('reports a statically referenced missing translation key', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-proxy-hub-i18n-'));
  try {
    fs.mkdirSync(path.join(dir, 'i18n'));
    fs.writeFileSync(path.join(dir, 'i18n', 'dict.json'), JSON.stringify({ known: { en: 'Known', zh: '已知' } }));
    fs.writeFileSync(path.join(dir, 'Broken.tsx'), "export const Broken = () => <>{t('missing.key')}</>;");
    assert.ok(lint(dir).offenders.some(item => item.value === 'missing.key' && item.message.includes('missing')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('catches English JSX copy such as Native workspace', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-proxy-hub-i18n-'));
  try {
    fs.writeFileSync(path.join(dir, 'Broken.tsx'), `
      export function Broken() {
        return <span>Native workspace</span>;
      }
    `);
    const result = lint(dir);
    assert.equal(result.bad, 1);
    assert.equal(result.offenders[0].value, 'Native workspace');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('catches untranslated user-facing JSX attributes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-proxy-hub-i18n-'));
  try {
    fs.writeFileSync(path.join(dir, 'Broken.tsx'), 'const nav = { label: "Choose model" }; const view = <input placeholder="Enter name" aria-label="Workspace name" />;');
    assert.equal(lint(dir).bad, 3);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('allows translated calls and technical JSX values', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-proxy-hub-i18n-'));
  try {
    fs.writeFileSync(path.join(dir, 'Good.tsx'), `
      const t = (key) => key;
      export function Good() {
        return <><span>{t('comfyui.native.eyebrow')}</span><code>1024x1024</code></>;
      }
    `);
    assert.equal(lint(dir).bad, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
