#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
function format(text) {
  const lines = text.split('\n');
  let start = -1, indent = '';
  const entryPattern = /^( +)([A-Za-z_$][\w$]*):\s*(['"`].+)$/;
  function align(end) {
    if (start < 0) return;
    const entries = lines.slice(start, end).map(line => entryPattern.exec(line));
    const width = Math.max(...entries.map(entry => entry[2].length));
    for (let i = start; i < end; i++) {
      const [, indent, key, value] = entries[i - start];
      lines[i] = `${indent}${key}:${' '.repeat(width - key.length + 1)}${value}`;
    }
    start = -1;
  }
  for (let i = 0; i < lines.length; i++) {
    const entry = entryPattern.exec(lines[i]);
    if (!entry || (start >= 0 && entry[1] !== indent)) align(i);
    if (entry && start < 0) { start = i; indent = entry[1]; }
  }
  align(lines.length);
  return lines.join('\n');
}
if (require.main === module) {
  const file = path.resolve(__dirname, '../server/src/paths.ts');
  const before = fs.readFileSync(file, 'utf8'), after = format(before);
  if (process.argv.includes('--check')) {
    if (before !== after) { console.error('Run pnpm lint --fix to align path values.'); process.exitCode = 1; }
  } else if (before !== after) fs.writeFileSync(file, after);
}
module.exports = { format };
