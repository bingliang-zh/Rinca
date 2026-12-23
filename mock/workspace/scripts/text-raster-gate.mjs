import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pngjs from 'pngjs';
import { acceptsTextRaster } from './text-raster.mjs';

const visual = fileURLToPath(new URL('../__visual__/linux/', import.meta.url));
const references = await readFile(join(visual, 'text-raster-goldens.json'), 'utf8')
  .then(JSON.parse).catch(error => { if (error.code === 'ENOENT') return {}; throw error; });
const record = process.env.STORYBOOK_RECORD_TEXT_RASTER === '1' && process.env.STORYBOOK_ARTIFACT_DIR;
const hash = value => createHash('sha256').update(value).digest('hex');
const decode = buffer => pngjs.PNG.sync.read(buffer);
const readGolden = key => readFile(join(visual, '__baselines__', key));
const validComponent = name => /^[\w.-]+$/.test(name) && !['.', '..'].includes(name);
export const needsTextRasterFacts = key => Boolean(record || Object.hasOwn(references, key));

export function matchesRaster(expected, actual, reference, { signature, bounds }) {
  const paint = reference?.reviewedPaint ? hash(actual.data) : undefined;
  return acceptsTextRaster(expected, actual, reference, { signature, bounds, paint });
}

export async function checkTextRaster(key, png, facts) {
  if (!facts || !key.split('/').every(validComponent) || !needsTextRasterFacts(key)) return false;
  const original = await readGolden(key);
  const expected = decode(original), actual = decode(png);
  const signature = hash(JSON.stringify(facts.visible));
  const golden = hash(original);
  // A browser runner can scale its test iframe. The DOM reports CSS units,
  // whereas the addon's screenshot is cropped in the outer viewport.
  const [w, h] = facts.size;
  if (!(w > 0 && h > 0)) return false;
  const sx = actual.width / w, sy = actual.height / h;
  const bounds = facts.bounds.map(([l, t, r, b]) => [Math.floor(l * sx), Math.floor(t * sy), Math.ceil(r * sx), Math.ceil(b * sy)]);
  const reference = references[key];
  const exact = expected.width === actual.width && expected.height === actual.height && expected.data.equals(actual.data);
  if (record) {
    const dir = join(record, 'text-raster');
    if (exact || reference) await mkdir(dir, { recursive: true });
    if (exact) await writeFile(join(dir, `${hash(key)}.json`), JSON.stringify({ key, golden, signature, bounds }));
    if (reference) await writeFile(join(dir, `${hash(key)}.facts.json`), JSON.stringify({ key, ...facts }));
  }
  if (exact || reference?.golden !== golden) return false;
  const accepted = matchesRaster(expected, actual, reference, { signature, bounds });
  if (!accepted && !record) {
    console.log(`vis ${key}: text-raster fallback rejected (${reference.signature !== signature ? 'DOM state differs' : 'pixels exceed text-raster bounds'})`);
    if (process.env.STORYBOOK_ARTIFACT_DIR) {
      const dir = join(process.env.STORYBOOK_ARTIFACT_DIR, 'text-raster');
      await mkdir(dir, { recursive: true });
      const evidence = facts.visible.map(row => [row[0], row[0] === 'glyph' ? row[2] : row[0] === 'text' ? null : row[1], hash(JSON.stringify(row))]);
      await writeFile(join(dir, `${hash(key)}.rejected.json`), JSON.stringify({ key, signature, evidence }));
    }
  }
  return accepted;
}

// Reuse the addon's saved result, never another screenshot taken after the assertion.
export async function reviewTextRaster({ testPath }, filename, facts) {
  if (!testPath || !facts) return false;
  const source = basename(testPath);
  if (!validComponent(source) || !validComponent(filename) || !filename.endsWith('.png')) return false;
  const key = `${source}/${filename}`;
  if (!needsTextRasterFacts(key)) return false;
  const png = await readFile(join(visual, '__results__', key)).catch(error => {
    if (error.code === 'ENOENT' && record) return null;
    throw error;
  });
  return png ? checkTextRaster(key, png, facts) : false;
}
