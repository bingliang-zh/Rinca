#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const ts = require(require.resolve('typescript', { paths: [path.join(root, 'web/app')] }));
const owner = 'web/shared/src/components/SecretInput.tsx';

function lint(file, text) {
  if (file === owner || !/password/i.test(text)) return [];
  const lines = new Set();
  const flag = offset => lines.add(text.slice(0, offset).split('\n').length);
  // Scan HTML and HTML embedded in server-side templates. Quoted values may
  // contain '>' and JSX expressions can contain ternaries or arrow functions.
  const markup = text.replace(/<!--[\s\S]*?-->/g, s => s.replace(/[^\n]/g, ' ')).replace(/\\(["'])/g, '$1');
  for (const tag of markup.matchAll(/<input\b(?:"[^"]*"|'[^']*'|\{[^{}]*\}|[^'"{}>])*>/gi)) {
    if (/\s(?:(?:type|name)\s*=\s*(?:["']?password\b|\$?\{[^}]*["'`]password["'`])|autocomplete\s*=\s*["']?(?:current|new)-password\b)/i.test(tag[0])) flag(tag.index);
  }
  function scanScript(code, offset) {
    const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
    const report = node => flag(offset + node.getStart());
    const bindings = new Map();
    function password(node, seen = new Set()) {
      if (!node || seen.has(node)) return false;
      seen.add(node);
      if (ts.isStringLiteralLike(node)) return node.text.toLowerCase() === 'password';
      if (ts.isIdentifier(node)) return password(bindings.get(node.text), seen);
      if (ts.isConditionalExpression(node)) return password(node.whenTrue, seen) || password(node.whenFalse, seen);
      if (ts.isBinaryExpression(node)) return password(node.left, seen) || password(node.right, seen);
      if (ts.isJsxExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return password(node.expression, seen);
      return false;
    }
    function visit(node) {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) bindings.set(node.name.text, node.initializer);
      if ((ts.isJsxAttribute(node) || ts.isPropertyAssignment(node)) && /^type$/i.test(node.name.text) && password(node.initializer)) report(node);
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        /(?:\.type|\[['"]type['"]\])$/i.test(node.left.getText()) && password(node.right)) report(node);
      if (ts.isCallExpression(node) && node.expression.getText().endsWith('.setAttribute') &&
        node.arguments[0]?.text?.toLowerCase() === 'type' && password(node.arguments[1])) report(node);
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  if (/\.[cm]?[jt]sx?$/.test(file)) scanScript(text, 0);
  else for (const script of markup.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    scanScript(script[1], script.index + script[0].indexOf('>') + 1);
  }
  return [...lines].map(line => `${file}:${line}: use @hub/shared SecretInput with its reveal button, not a raw password field`);
}

// Docker lint runs without .git. Include new untracked sources locally too.
function* files(dir = root) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    const relative = path.relative(root, absolute).split(path.sep).join('/');
    if (entry.isDirectory()) {
      if (['.git', 'node_modules', 'dist', 'coverage', 'storybook-static', 'vendor', '__visual__', '.cache', '.vite'].includes(entry.name)
        || /^(public\/(app|admin)|server\/data|proto\/gen)$/.test(relative)) continue;
      yield* files(absolute);
    } else if (entry.isFile() && /\.(?:[cm]?[jt]sx?|html?|vue|svelte|ejs|hbs|go|py)$/i.test(relative) && relative !== 'scripts/lint-secret-input.test.cjs') {
      yield relative;
    }
  }
}
if (require.main === module) {
  const errors = [...files()].flatMap(file => lint(file, fs.readFileSync(path.join(root, file), 'utf8')));
  if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; }
  else console.log(`Password fields use ${owner}.`);
}
module.exports = { lint };
