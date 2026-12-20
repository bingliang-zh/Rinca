#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { format } = require('./format-route-paths.cjs');
const root = path.resolve(__dirname, '..');
const ts = require(require.resolve('typescript', { paths: [path.join(root, 'server')] }));

function sortPaths(text) {
  const source = ts.createSourceFile('paths.ts', text, ts.ScriptTarget.Latest, true);
  if (source.parseDiagnostics.length) throw new Error('Cannot sort an invalid paths.ts file.');
  const targets = new Map();
  for (const statement of source.statements) if (ts.isVariableStatement(statement)) {
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || !['paths', 'pathBase'].includes(declaration.name.text) || !declaration.initializer) continue;
      let value = declaration.initializer;
      while (ts.isAsExpression(value) || ts.isSatisfiesExpression(value)) value = value.expression;
      if (ts.isObjectLiteralExpression(value)) targets.set(declaration.name.text, value);
    }
  }
  if (!targets.has('paths')) throw new Error('Cannot find the paths object.');
  function render(object) {
    const properties = [...object.properties];
    if (!properties.length) return text.slice(object.getStart(source), object.end);
    const entries = properties.map(prop => {
      if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
        throw new Error('Cannot safely sort nonstandard path properties.');
      }
      const start = prop.getStart(source), end = prop.end;
      let content = text.slice(start, end);
      let value = prop.initializer;
      while (ts.isAsExpression(value) || ts.isSatisfiesExpression(value)) value = value.expression;
      if (ts.isObjectLiteralExpression(value)) {
        const valueStart = value.getStart(source);
        content = text.slice(start, valueStart) + render(value) + text.slice(value.end, end);
      }
      return { key: prop.name.text, start, end, content };
    });
    const prefix = text.slice(object.getStart(source), entries[0].start);
    const suffix = text.slice(entries.at(-1).end, object.end);
    const gaps = entries.slice(1).map((entry, i) => text.slice(entries[i].end, entry.start));
    if (!/^\{\s*$/.test(prefix) || !/^\s*,?\s*\}$/.test(suffix) || gaps.some(gap => !/^\s*,\s*$/.test(gap))) {
      throw new Error('Cannot safely sort path properties with comments or unusual separators.');
    }
    if (new Set(entries.map(entry => entry.key)).size !== entries.length) throw new Error('Cannot sort duplicate path properties.');
    const ordered = [...entries].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    return prefix + ordered.map((entry, i) => entry.content + (gaps[i] ?? '')).join('') + suffix;
  }
  let result = text;
  for (const target of [...targets.values()].sort((a, b) => b.getStart(source) - a.getStart(source))) {
    result = result.slice(0, target.getStart(source)) + render(target) + result.slice(target.end);
  }
  return result;
}

if (require.main === module) {
  try {
    const relative = 'server/src/paths.ts';
    const file = path.join(root, relative);
    const fix = text => format(sortPaths(text));
    if (process.env.LINT_FIX_STAGED === '1') {
      const git = (args, options = {}) => execFileSync('git', args, { cwd: root, ...options });
      const changed = git(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z', '--', relative], { encoding: 'utf8' }).split('\0').includes(relative);
      const entry = changed ? git(['ls-files', '--stage', '--', relative], { encoding: 'utf8' }).trim() : '';
      const match = /^(100644|100755) ([a-f0-9]+) 0\t/.exec(entry);
      if (match) {
        const before = git(['show', `:${relative}`], { encoding: 'utf8' });
        const after = fix(before);
        if (before !== after) {
          const hash = git(['hash-object', '-w', '--stdin'], { input: after, encoding: 'utf8' }).trim();
          git(['update-index', '--cacheinfo', `${match[1]},${hash},${relative}`]);
          // Never overwrite partially staged work.
          if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === before) fs.writeFileSync(file, after);
        }
      }
    } else {
      const before = fs.readFileSync(file, 'utf8');
      const after = fix(before);
      if (after !== before) fs.writeFileSync(file, after);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
module.exports = { sortPaths };
