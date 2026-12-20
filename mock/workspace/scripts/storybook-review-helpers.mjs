import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';

export async function storySource(root, story) {
  if (typeof story.importPath !== 'string') throw new Error(`Missing importPath for ${story.id}`);
  const file = resolve(root, story.importPath), fromRoot = relative(root, file);
  if (fromRoot.startsWith('..') || isAbsolute(fromRoot)) throw new Error(`Story path outside workspace: ${story.importPath}`);
  return { id: story.id, title: story.title, name: story.name, exportName: story.exportName,
    importPath: story.importPath, source: await readFile(file, 'utf8') };
}

export function parseReview(response) {
  const output = (response.output || []).flatMap(item => item.content || [])
    .filter(item => item.type === 'output_text').map(item => item.text).join('\n');
  const result = JSON.parse(output.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
  if (!['pass', 'fail', 'inconclusive'].includes(result?.status) || typeof result.reason !== 'string') {
    throw new Error('Invalid review JSON');
  }
  return result;
}

export function requirePassingReview(result, storyId) {
  if (result.status !== 'pass') throw new Error(`${storyId}: ${result.status}: ${result.reason}`);
  return result;
}
