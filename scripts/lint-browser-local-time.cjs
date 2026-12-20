#!/usr/bin/env node
/**
 * Keep browser-local date rendering behind the app's shared formatter.
 *
 * Components must not choose their own locale/time zone. The one approved
 * formatter maps the selected app language to a locale and intentionally lets
 * Intl use the browser's local time zone.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_ROOT = path.resolve(__dirname, '..', 'web', 'app', 'src');
const FORMATTER_RELATIVE_PATH = path.join('i18n', 'dateTime.ts');
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx']);
const DIRECT_DATE_METHODS = new Set([
  'toLocaleDateString',
  'toLocaleTimeString',
]);

function loadTypeScript() {
  try {
    return require(require.resolve('typescript', {
      paths: [path.resolve(__dirname, '..', 'web', 'app')],
    }));
  } catch (error) {
    throw new Error(`Unable to load TypeScript: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== 'dist') walk(fullPath, out);
    } else if (
      entry.isFile()
      && SOURCE_EXTENSIONS.has(path.extname(entry.name))
      && !/\.test\.[cm]?[jt]sx?$/.test(entry.name)
    ) {
      out.push(fullPath);
    }
  }
  return out;
}

function position(sourceFile, node) {
  const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return { line: start.line + 1, col: start.character + 1 };
}

function propertyName(ts, node) {
  if (ts.isIdentifier(node) || ts.isStringLiteral(node)) return node.text;
  return null;
}

function unwrap(ts, node) {
  let current = node;
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isTypeAssertionExpression(current)
    || ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function isDateConstructor(ts, node) {
  const current = unwrap(ts, node);
  return (
    (ts.isNewExpression(current) || ts.isCallExpression(current))
    && ts.isIdentifier(current.expression)
    && current.expression.text === 'Date'
  );
}

function isIntlDateTimeFormat(ts, expression) {
  const current = unwrap(ts, expression);
  return ts.isPropertyAccessExpression(current)
    && ts.isIdentifier(current.expression)
    && current.expression.text === 'Intl'
    && current.name.text === 'DateTimeFormat';
}

function lint(root = DEFAULT_ROOT) {
  const ts = loadTypeScript();
  const formatterFile = path.resolve(root, FORMATTER_RELATIVE_PATH);
  const offenders = [];

  if (!fs.existsSync(formatterFile)) {
    offenders.push({
      file: path.relative(process.cwd(), formatterFile),
      line: 1,
      col: 1,
      message: 'shared browser-local date formatter is missing',
    });
  }

  for (const file of walk(root)) {
    const sourceFile = ts.createSourceFile(
      file,
      fs.readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      path.extname(file) === '.tsx' ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const isFormatter = path.resolve(file) === formatterFile;
    const dateIdentifiers = new Set();

    function add(node, message) {
      offenders.push({
        file: path.relative(process.cwd(), file),
        ...position(sourceFile, node),
        message,
      });
    }

    function collectDateIdentifiers(node) {
      if (
        ts.isVariableDeclaration(node)
        && ts.isIdentifier(node.name)
        && node.initializer
        && isDateConstructor(ts, node.initializer)
      ) {
        dateIdentifiers.add(node.name.text);
      }
      if (
        ts.isParameter(node)
        && ts.isIdentifier(node.name)
        && node.type
        && ts.isTypeReferenceNode(node.type)
        && ts.isIdentifier(node.type.typeName)
        && node.type.typeName.text === 'Date'
      ) {
        dateIdentifiers.add(node.name.text);
      }
      ts.forEachChild(node, collectDateIdentifiers);
    }
    collectDateIdentifiers(sourceFile);

    function isKnownDate(node) {
      const current = unwrap(ts, node);
      return isDateConstructor(ts, current)
        || (ts.isIdentifier(current) && dateIdentifiers.has(current.text));
    }

    function visit(node) {
      if (isFormatter) {
        if (
          (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node))
          && propertyName(ts, node.name) === 'timeZone'
        ) {
          add(node, 'shared formatter must omit timeZone so the browser local zone is used');
        }
      } else {
        if (
          (ts.isNewExpression(node) || ts.isCallExpression(node))
          && isIntlDateTimeFormat(ts, node.expression)
        ) {
          add(node, 'use formatBrowserLocalDateTime() instead of Intl.DateTimeFormat() in app components');
        }

        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
          const method = node.expression.name.text;
          if (
            DIRECT_DATE_METHODS.has(method)
            || (method === 'toLocaleString' && isKnownDate(node.expression.expression))
          ) {
            add(node, `use formatBrowserLocalDateTime() instead of Date.${method}()`);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(sourceFile);
  }

  return { bad: offenders.length, offenders };
}

if (require.main === module) {
  let result;
  try {
    result = lint();
  } catch (error) {
    console.error(`[browser-local-time-lint] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  if (result.bad === 0) {
    console.log('[browser-local-time-lint] OK — app date rendering uses the shared browser-local formatter.');
    process.exit(0);
  }

  console.error(`[browser-local-time-lint] FAIL — ${result.bad} date rendering violation(s) found.`);
  for (const offender of result.offenders) {
    console.error(`  ${offender.file}:${offender.line}:${offender.col} ${offender.message}`);
  }
  process.exit(1);
}

module.exports = { lint };
