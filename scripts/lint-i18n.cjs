#!/usr/bin/env node
/**
 * Fail the build if app source contains user-facing strings outside i18n.
 *
 * `web/app/src/i18n/dict.json` is the single home for translated copy. The
 * check keeps the historical non-ASCII guard and adds a TypeScript AST pass
 * for JSX text and rendered string expressions, so English-only literals such
 * as `<span>Native workspace</span>` are caught too.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', 'web', 'app', 'src');
const EXTS = new Set(['.ts', '.tsx', '.css']);
const SKIP_DIRS = new Set(['node_modules', 'dist']);
const SKIP_FILES = new Set(['dict.json']);
const NEUTRAL_VALUES = require('./i18n-neutral.json');

// Pure typography that doesn't change meaning per language.
const ALLOWED = new Set([
  '—', '–', '…', '·', '─', '→', '←', '↑', '↓', '°', '×', '±', '©', '™', '®',
  ' ', '❯', '⋯', '●', '◆', '▸', '▾',
]);

function loadTypeScript() {
  try {
    return require(require.resolve('typescript', {
      paths: [path.resolve(__dirname, '..', 'web', 'app')],
    }));
  } catch (error) {
    console.error('[i18n-lint] Unable to load TypeScript for JSX inspection.');
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return null;
  }
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name), out);
    } else if (entry.isFile() && !SKIP_FILES.has(entry.name) && !/\.test\.[^.]+$/.test(entry.name) && EXTS.has(path.extname(entry.name))) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

function isTechnicalText(value) {
  const text = value.replace(/\s+/g, ' ').trim();
  const technicalTokens = new Set([
    'N/A', 'v', 'EN', 'ZH', 'MODE', 'FAQ', 'API', 'URL', 'LLM',
    'png', 'jpeg', 'webp', 'auto', 'low', 'medium', 'high',
    'user', 'assistant', 'chat', 'session', 'history', 'image', 'audio', 'video',
    'unix', 'windows', 'macos / linux', 'macOS / Linux', 'Windows',
    'completed', 'failed', 'llm', 'comfyui', 's', 'en',
  ]);
  if (!text || technicalTokens.has(text)) return true;
  // Numbers, dimensions, identifiers, paths, URLs, and short protocol
  // labels are values rather than prose that needs translation.
  if (!/[A-Za-z]/.test(text)) return true;
  if (/^[A-Z0-9][A-Z0-9/:+#%×xX_-]{0,4}$/.test(text)) return true;
  if (/^[0-9][A-Za-z0-9./:+#%×xX_-]*$/.test(text)) return true;
  if (/^[a-z0-9]+_\.\.\.$/.test(text)) return true;
  return false;
}

function getPosition(sourceFile, node) {
  const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  const lineStart = sourceFile.getLineStarts()[start.line];
  const lineEnd = sourceFile.getLineStarts()[start.line + 1] ?? sourceFile.text.length;
  return {
    line: start.line + 1,
    col: start.character + 1,
    snippet: sourceFile.text.slice(lineStart, lineEnd).split('\n')[0].trim().slice(0, 120),
  };
}

function isUnderTranslationCall(ts, node) {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isCallExpression(current)) {
      const expression = current.expression;
      if (ts.isIdentifier(expression) && (expression.text === 't' || expression.text === 'translate')) {
        return true;
      }
    }
  }
  return false;
}

function containsTranslationCall(ts, node) {
  let found = false;
  function visit(current) {
    if (found) return;
    if (ts.isCallExpression(current)) {
      const expression = current.expression;
      if (ts.isIdentifier(expression) && (expression.text === 't' || expression.text === 'translate')) {
        found = true;
        return;
      }
    }
    ts.forEachChild(current, visit);
  }
  visit(node);
  return found;
}

function isInsideTechnicalElement(ts, node) {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isJsxElement(current)) {
      const tag = current.openingElement.tagName;
      if (ts.isIdentifier(tag) && (tag.text === 'code' || tag.text === 'pre')) return true;
    }
  }
  return false;
}

function isRenderedExpression(ts, node) {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isJsxAttribute(current)) return false;
    if (ts.isJsxExpression(current)) {
      return ts.isJsxElement(current.parent) || ts.isJsxFragment(current.parent);
    }
  }
  return false;
}

function lintDictionary(entries, neutralValues = NEUTRAL_VALUES) {
  const errors = [];
  for (const [key, entry] of Object.entries(entries)) {
    if (!entry || typeof entry.en !== 'string' || !entry.en.trim() || typeof entry.zh !== 'string' || !entry.zh.trim()) {
      errors.push({ key, message: 'English and Chinese translations must both be nonempty' });
    } else if (!/\p{Script=Han}/u.test(entry.zh)) {
      const reviewed = neutralValues[key];
      const matches = typeof reviewed === 'string' ? entry.en === reviewed && entry.zh === reviewed
        : reviewed && entry.en === reviewed.en && entry.zh === reviewed.zh;
      if (!matches) errors.push({ key, message: 'Chinese text needs translation or a reviewed language-neutral exception' });
    }
  }
  return errors;
}

function lint(root = ROOT) {
  const ts = loadTypeScript();
  if (!ts) return { bad: 1, offenders: [] };

  let bad = 0;
  const offenders = [];
  const dictFile = path.join(root, 'i18n', 'dict.json');
  const dictionary = fs.existsSync(dictFile) ? JSON.parse(fs.readFileSync(dictFile, 'utf8')) : null;
  if (dictionary) {
    const lines = fs.readFileSync(dictFile, 'utf8').split('\n');
    for (const error of lintDictionary(dictionary)) {
      bad++;
      offenders.push({ file: path.relative(process.cwd(), dictFile), line: lines.findIndex(line => line.includes(JSON.stringify(error.key))) + 1,
        col: 1, value: error.key, message: error.message, snippet: JSON.stringify(dictionary[error.key]) });
    }
  }
  function add(file, sourceFile, node, value, message) {
    bad++;
    offenders.push({
      file: path.relative(process.cwd(), file),
      ...getPosition(sourceFile, node),
      value,
      message,
    });
  }

  for (const file of walk(root)) {
    const text = fs.readFileSync(file, 'utf8');
    const ext = path.extname(file);
    const sourceFile = ext === '.tsx' || ext === '.ts'
      ? ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ext === '.tsx' ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
      : null;

    // Keep the original non-ASCII guard for all app source formats.
    const lines = text.split('\n');
    const lineStarts = [];
    let lineOffset = 0;
    for (const line of lines) {
      lineStarts.push(lineOffset);
      lineOffset += line.length + 1;
    }
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
      const line = lines[lineIndex];
      for (let column = 0; column < line.length; column++) {
        const character = line[column];
        if (character.charCodeAt(0) < 0x80 || ALLOWED.has(character)) continue;
        const pseudoSource = {
          text,
          getLineAndCharacterOfPosition: () => ({ line: lineIndex, character: column }),
          getLineStarts: () => lineStarts,
        };
        const pseudoNode = { getStart: () => lineIndex };
        add(file, pseudoSource, pseudoNode, character, 'non-ASCII text must live in dict.json');
      }
    }

    if (!sourceFile) continue;
    function visit(node) {
      if (dictionary && ts.isCallExpression(node) && ts.isIdentifier(node.expression)
        && (node.expression.text === 't' || node.expression.text === 'translate')
        && node.arguments.length && ts.isStringLiteral(node.arguments[0])
        && !Object.hasOwn(dictionary, node.arguments[0].text)) {
        add(file, sourceFile, node, node.arguments[0].text, 'translation key is missing from dict.json');
      }
      if (ts.isJsxAttribute(node) && ['title', 'placeholder', 'aria-label', 'alt'].includes(node.name.getText(sourceFile))
        && node.initializer && ts.isStringLiteral(node.initializer) && !isTechnicalText(node.initializer.text)) {
        add(file, sourceFile, node, node.initializer.text, 'user-facing JSX attribute must use t("key")');
      }
      if (ts.isJsxAttribute(node) && ['title', 'placeholder', 'aria-label', 'alt'].includes(node.name.getText(sourceFile))
        && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
        const inspect = expression => {
          if (ts.isStringLiteral(expression) && !isTechnicalText(expression.text))
            add(file, sourceFile, expression, expression.text, 'user-facing JSX attribute must use t("key")');
          else if (ts.isConditionalExpression(expression)) { inspect(expression.whenTrue); inspect(expression.whenFalse); }
        };
        inspect(node.initializer.expression);
      }
      if (ts.isPropertyAssignment(node) && node.name.getText(sourceFile) === 'label'
        && ts.isStringLiteral(node.initializer) && !isTechnicalText(node.initializer.text)
        && !(dictionary && Object.hasOwn(dictionary, node.initializer.text))) {
        add(file, sourceFile, node, node.initializer.text, 'static label must use t("key")');
      }
      if (node.parent && (node.parent.kind === ts.SyntaxKind.BinaryExpression || node.parent.kind === ts.SyntaxKind.CallExpression)) return;
      if (ts.isJsxText(node)) {
        const value = node.getText(sourceFile).replace(/\s+/g, ' ').trim();
        if (!isInsideTechnicalElement(ts, node) && !isTechnicalText(value)) {
          add(file, sourceFile, node, value, 'literal JSX text must use t("key")');
        }
      } else if (
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
        && isRenderedExpression(ts, node)
        && !isInsideTechnicalElement(ts, node)
        && !isUnderTranslationCall(ts, node)
        && !isTechnicalText(node.text)
      ) {
        add(file, sourceFile, node, node.text, 'rendered JSX string must use t("key")');
      } else if (ts.isTemplateExpression(node) && isRenderedExpression(ts, node)) {
        const value = node.getText(sourceFile);
        if (
          !isInsideTechnicalElement(ts, node)
          && !isUnderTranslationCall(ts, node)
          && !containsTranslationCall(ts, node)
          && !isTechnicalText(value)
        ) {
          add(file, sourceFile, node, value, 'rendered JSX template must use t("key")');
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(sourceFile);
  }
  return { bad, offenders };
}

if (require.main === module) {
  const result = lint();
  if (result.bad === 0) {
    console.log('[i18n-lint] OK — dictionary entries and app source are valid.');
    process.exit(0);
  }
  console.error(`[i18n-lint] FAIL — ${result.bad} issue(s) found.`);
  console.error('');
  const seen = new Set();
  for (const offender of result.offenders.slice(0, 50)) {
    const signature = `${offender.file}:${offender.line}`;
    if (seen.has(signature)) continue;
    seen.add(signature);
    console.error(`  ${offender.file}:${offender.line}:${offender.col} "${offender.value}"`);
    console.error(`    ${offender.message}`);
    console.error(`    ${offender.snippet}`);
  }
  if (result.offenders.length > 50) console.error(`  ... and ${result.offenders.length - 50} more`);
  process.exit(1);
}

module.exports = { lint, lintDictionary };
