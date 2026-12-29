import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, posix, relative, resolve } from 'node:path';

const FULL_REVIEW_TRIGGERS = new Set([
  'skills/storybook-review/SKILL.md',
  'mock/workspace/scripts/storybook-ai-test.mjs',
  'mock/workspace/scripts/storybook-review-helpers.mjs',
]);

const RELATIVE_IMPORT = /\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
const EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.css', '/index.ts', '/index.tsx', '/index.js', '/index.jsx'];

const toPosix = file => file.replaceAll('\\', '/').replace(/^\.\//, '');

export function changedFilesFromGit(repoRoot, baseRef) {
  const out = execFileSync('git', ['diff', '--name-only', '--diff-filter=ACMRT', `${baseRef}...HEAD`], {
    cwd: repoRoot, encoding: 'utf8',
  });
  return out.split(/\r?\n/).map(line => toPosix(line.trim())).filter(Boolean);
}

export function hasRelevantChanges(changedFiles) {
  return changedFiles.some(file =>
    FULL_REVIEW_TRIGGERS.has(file) || file.startsWith('mock/workspace/src/')
  );
}

function resolveImportCandidates(storyFile, specifier) {
  const base = posix.normalize(posix.join(posix.dirname(storyFile), specifier));
  const stripped = base.replace(/\.(?:[cm]?js|tsx?)$/, '');
  const results = new Set([base]);
  for (const ext of EXTENSIONS) {
    results.add(base + ext);
    if (stripped !== base) results.add(stripped + ext);
  }
  return results;
}

export async function selectChangedReviewScope({
  changedFiles,
  stories,
  repoRoot,
  workspaceRoot,
  readSource = async absPath => readFile(absPath, 'utf8'),
}) {
  const normalized = changedFiles.map(toPosix);
  if (normalized.some(file => FULL_REVIEW_TRIGGERS.has(file))) {
    return { mode: 'full', stories, reviewCategories: true, reason: 'review rules or runner changed' };
  }
  const changedSet = new Set(normalized);
  const importCache = new Map();
  const matched = [];
  for (const story of stories) {
    const absPath = resolve(workspaceRoot, story.importPath);
    const storyFile = toPosix(relative(repoRoot, absPath));
    if (changedSet.has(storyFile)) {
      matched.push(story);
      continue;
    }
    let imports = importCache.get(storyFile);
    if (!imports) {
      imports = [];
      try {
        const text = await readSource(absPath);
        for (const match of text.matchAll(RELATIVE_IMPORT)) imports.push(match[1]);
      } catch { /* unreadable story file will be caught elsewhere if needed */ }
      importCache.set(storyFile, imports);
    }
    const touchedImport = imports.some(spec => {
      for (const candidate of resolveImportCandidates(storyFile, spec)) {
        if (changedSet.has(candidate)) return true;
      }
      return false;
    });
    if (touchedImport) matched.push(story);
  }
  if (!matched.length) {
    return { mode: 'skip', stories: [], reviewCategories: false, reason: 'no Storybook stories affected by diff' };
  }
  return {
    mode: 'changed',
    stories: matched,
    reviewCategories: true,
    reason: `${matched.length} story(ies) affected by diff`,
  };
}
