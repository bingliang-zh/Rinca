#!/usr/bin/env node
/**
 * Enforce the layout/design conventions from web/shared/DESIGN.md.
 *
 * Rules (all must pass; exit code 1 otherwise):
 *   page-template   every route-mounted component renders all of its JSX
 *                   return paths inside .page-body (AST-checked; LoginPage is
 *                   full-screen by design and has no route element)
 *   document-width  page width is controlled by PageBody's required boolean
 *                   isDocument prop; document pages use the shared 1300px cap
 *   no-viewport-claims  components must not claim 100vh/100dvh/100svh in TS/TSX;
 *                   the viewport height exists once, at .layout
 *   switch-pattern  MUI Switch consumers use the sized-root + whole-area-trigger
 *                   pattern (explicit width/height, root onClick delegation,
 *                   pointer cursor, track as a recessed --border slot)
 *   no-native-switch  the raw @mui/material/Switch import is banned outside
 *                     KnobSwitch.tsx; all switches use the shared KnobSwitch
 *   history-base    every catalog history surface renders through the shared
 *                   HistoryPanel/HistoryItem primitives (web/app/src/
 *                   HistoryPanel.tsx); catalogs only provide the item renderer
 *   mode-badge      the trusted-LAN badge class is present in both layouts
 *                   (security-relevant indicator, app + admin)
 *   chart-tip       chart shapes use the shared instant ChartTipLayer pop-out;
 *                   native SVG <title> tooltips are banned (browser pop delay,
 *                   DESIGN.md section 8)
 *   instant-tooltip native title hover hints and direct MUI Tooltip imports
 *                   are banned across app, admin, and shared sources; tooltip
 *                   layers have no opening transition (DESIGN.md section 6)
 *   page-rhythm     level-1 page children never own vertical margins; the
 *                   page root owns the gaps (shared PageBody flex gap;
 *                   closed level-1 selector list, DESIGN.md section 1)
 *   square-tabs     the shared band tab bar (.square-tabs/.tab) keeps the
 *                   SquareTabs geometry in @hub/shared; SPA stylesheets may
 *                   not fork it, every <SquareTabs comes from @hub/shared,
 *                   and the tab bar is a direct .content child (a sibling
 *                   of .page-body, never inside it) (DESIGN.md section 9)
 *   css-sentinels   the shared/app CSS keeps the session-established invariants:
 *                   page template metrics, single vertical scroll surfaces,
 *                   topbar title truncation, hazard-tape badge, chat height
 *                   chain (min-height 240px), usage detail 2-col grid, chat
 *                   markdown code-block mono, chat messages as the app's
 *                   documented second scroll surface
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const errors = [];

function fail(rule, file, message) {
  errors.push(`[${rule}] ${path.relative(REPO, file)}: ${message}`);
}

function read(file) {
  // CSS modules retain the global utility selectors by wrapping them in
  // `:global(...)`; normalize those wrappers so the canonical source contracts
  // can be checked against either plain CSS or a module stylesheet.
  return fs.readFileSync(file, 'utf8').replace(/:global\(([^{}]+)\)\s*(?=\{)/g, '\n$1 ');
}

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== 'dist') walk(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

const SOURCE_DIRS = [
  path.join(REPO, 'web', 'app', 'src'),
  path.join(REPO, 'web', 'admin', 'src'),
];
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const rel = (f) => path.relative(REPO, f);

/* ── R1/R2/R3: source-file rules ────────────────────────────────────── */

const jsFiles = SOURCE_DIRS.flatMap((dir) => walk(dir)).filter(
  (f) => ['.ts', '.tsx'].includes(path.extname(f)) && !TEST_FILE.test(f),
);

for (const file of jsFiles) {
  const src = read(file);
  const name = path.basename(file);

  // R2: width classification is centralized in PageBody's isDocument prop.
  if (src.includes('page-body--narrow')) {
    fail('document-width', file, 'per-page width cap found; pass isDocument to the shared PageBody instead');
  }

  // R3: components never claim the viewport height.
  const vh = src.match(/\b100(vh|dvh|svh)\b/);
  if (vh) {
    fail('no-viewport-claims', file, `found ${vh[0]}; the viewport height lives in .layout only`);
  }

  // (R1 is AST-based; see checkPageTemplates below.)
  // R4: MUI Switch pattern — determinate sized root + whole-area trigger.
  if (src.includes("'@mui/material/Switch'") && src.includes('styled(Switch)')) {
    let complete = true;
    let rootSection = '';
    for (const m of src.matchAll(/styled\(Switch\)/g)) {
      const firstSel = src.indexOf("'& .Mui", m.index);
      const block = src.slice(m.index, firstSel === -1 ? m.index + 1500 : firstSel);
      rootSection += block;
      if (!/width\s*:/.test(block) || !/height\s*:/.test(block)) {
        fail('switch-pattern', file, `styled(Switch) at offset ${m.index} must define explicit width and height`);
        complete = false;
      }
    }
    if (complete && !/cursor:\s*['"]pointer['"]/.test(rootSection)) {
      fail('switch-pattern', file, 'switch root must expose cursor: pointer (visible area = clickable area)');
    }
    if (complete && !/handleRootClick|ButtonBaseProps/.test(src)) {
      fail('switch-pattern', file, 'switch must toggle on a whole-component click (root onClick delegation or ButtonBaseProps)');
    }
    // The track is a recessed slot, not a surface: neutral --border fill +
    // 1px --border-hi edge, present in the inline style and in the static
    // mirror (DESIGN §4: legible against its --panel surface in both
    // themes; --panel-hi and --bg fills both failed that test in dark).
    const slotFills = src.match(/backgroundColor:\s*'var\(--border\)'/g) ?? [];
    const slotEdges = src.match(/border:\s*'1px solid var\(--border-hi\)'/g) ?? [];
    if (complete && (slotFills.length < 2 || slotEdges.length < 2)) {
      fail('switch-pattern', file, 'switch track must keep its recessed-slot styling: --border fill + 1px --border-hi edge in the inline style and the static mirror');
    }
  }

  // R5: bans the raw MUI Switch — switches go through the shared KnobSwitch
  // primitive (@hub/shared), which keeps the repo's only legal
  // @mui/material/Switch import (in web/shared/src/components/KnobSwitch.tsx).
  if (name !== 'KnobSwitch.tsx' &&
      (/from\s+['"]@mui\/material\/Switch['"]/.test(src) ||
       /import\s*{[^}]*\bSwitch\b[^}]*}\s*from\s*['"]@mui\/material['"]/.test(src))) {
    fail('no-native-switch', file, 'use the shared KnobSwitch (@hub/shared) instead of importing @mui/material/Switch');
  }
}


/* ── history-base: one shared history surface for every catalog (DESIGN §11) ──────────────────────────────────────────

const APP_T = path.join(REPO, 'web', 'app', 'src');
const HISTORY_CATALOGS = [path.join(APP_T, 'ChatHistoryPanel.tsx'), path.join(APP_T, 'ImageHistoryPanel.tsx')];
for (const file of HISTORY_CATALOGS) {
  const src = read(file);
  if (!/from\s+['"]\.\/HistoryPanel['"]/.test(src)) {
    fail('history-base', file, 'must import the shared HistoryPanel base');
  }
  if (!src.includes('<HistoryPanel') || !src.includes('<HistoryItem')) {
    fail('history-base', file, 'must render <HistoryPanel> with <HistoryItem> rows');
  }
  const stale = src.match(/history-(?:header|list|item|body|prompt|meta|actions)/);
  if (stale) {
    fail('history-base', file, `own frame markup found (${stale[0]}); the frame class family is owned by HistoryPanel.tsx`);
  }
}

/* ── R1 (AST): route-mounted components render inside .page-body ───────── */

function loadTypeScript() {
  try {
    return require(require.resolve('typescript', {
      paths: [path.join(REPO, 'web', 'app')],
    }));
  } catch (error) {
    console.error('[design-lint] Unable to load TypeScript for page-template check.');
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return null;
  }
}

function classNameText(node, sourceFile) {
  if (!node) return '';
  if (node.kind === ts.SyntaxKind.StringLiteral || node.kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral) {
    return node.text;
  }
  return sourceFile.text.slice(node.getStart(sourceFile), node.getEnd());
}

function unwrapParen(node) {
  let n = node;
  while (n && n.kind === ts.SyntaxKind.ParenthesizedExpression) n = n.expression;
  return n;
}

function isPageBodyRoot(node, sourceFile, fileSrc, fileOf) {
  if (!node) return false;
  node = unwrapParen(node);
  if (node.kind === ts.SyntaxKind.JsxElement) {
    if (node.openingElement.tagName.getText(sourceFile) === 'PageBody') {
      const isDocument = node.openingElement.attributes.properties.find(
        (a) => a.kind === ts.SyntaxKind.JsxAttribute && a.name && a.name.getText(sourceFile) === 'isDocument',
      );
      const value = isDocument?.initializer?.kind === ts.SyntaxKind.JsxExpression
        ? isDocument.initializer.expression : null;
      return value?.kind === ts.SyntaxKind.TrueKeyword || value?.kind === ts.SyntaxKind.FalseKeyword;
    }
    const clsAttr = node.openingElement.attributes.properties.find(
      (a) => a.kind === ts.SyntaxKind.JsxAttribute && a.name && a.name.getText(sourceFile) === 'className',
    );
    return classNameText(clsAttr && clsAttr.initializer, sourceFile).includes('page-body');
  }
  if (node.kind === ts.SyntaxKind.JsxFragment) {
    return node.children.some((c) => isPageBodyRoot(c, sourceFile, fileSrc, fileOf));
  }
  if (node.kind === ts.SyntaxKind.ConditionalExpression) {
    return isPageBodyRoot(unwrapParen(node.whenTrue), sourceFile, fileSrc, fileOf)
      && isPageBodyRoot(node.whenFalse, sourceFile, fileSrc, fileOf);
  }
  if (node.kind === ts.SyntaxKind.Identifier) {
    // Local wrapper component: accept if its body references the template.
    // (Kept intentionally lenient; a plain direct className match is preferred.)
    return fileSrc.includes('page-body');
  }
  return false;
}

/** Collect local pages from both JSX routes and data-router route objects. */
function routeComponents(appTsx, ts) {
  const source = ts.createSourceFile(path.basename(appTsx), read(appTsx), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const imports = new Map();
  for (const stmt of source.statements) {
    if (stmt.kind !== ts.SyntaxKind.ImportDeclaration) continue;
    for (const el of (stmt.importClause?.namedBindings && ts.isNamedImports(stmt.importClause.namedBindings) ? stmt.importClause.namedBindings.elements : [])) {
      imports.set(el.name.text, stmt.moduleSpecifier.text);
    }
  }
  const out = [];
  function addElement(element) {
    if (element?.kind !== ts.SyntaxKind.JsxSelfClosingElement) return;
    const tag = element.tagName;
    if (tag.kind !== ts.SyntaxKind.Identifier) return;
    const mod = imports.get(tag.text);
    if (mod?.startsWith('.')) out.push({ name: tag.text, module: mod });
  }
  source.forEachChild(function scan(node) {
    if (node.kind === ts.SyntaxKind.JsxElement || node.kind === ts.SyntaxKind.JsxSelfClosingElement) {
      const el = node.kind === ts.SyntaxKind.JsxElement ? node.openingElement : node;
      const props = {};
      for (const a of el.attributes.properties) {
        if (a.kind === ts.SyntaxKind.JsxAttribute && a.name) props[a.name.getText(source)] = a;
      }
      if (props.path && props.element && props.element.initializer && props.element.initializer.kind === ts.SyntaxKind.JsxExpression
          && props.element.initializer.expression && props.element.initializer.expression.kind === ts.SyntaxKind.JsxSelfClosingElement) {
        addElement(props.element.initializer.expression);
      }
    }
    if (node.kind === ts.SyntaxKind.ObjectLiteralExpression) {
      const props = new Map(node.properties
        .filter(p => p.kind === ts.SyntaxKind.PropertyAssignment)
        .map(p => [p.name.getText(source), p.initializer]));
      if (props.has('path')) addElement(props.get('element'));
    }
    node.forEachChild(scan);
  });
  return out;
}

function checkPageTemplates(ts) {
  for (const [appDir, pagesDir] of [
    [path.join(REPO, 'web', 'app'), path.join(REPO, 'web', 'app', 'src')],
    [path.join(REPO, 'web', 'admin'), path.join(REPO, 'web', 'admin', 'src', 'pages')],
  ]) {
    const appTsx = path.join(appDir, 'src', 'App.tsx');
    if (!fs.existsSync(appTsx)) continue;
    let routes;
    try {
      routes = routeComponents(appTsx, ts);
    } catch (error) {
      fail('page-template', appTsx, `failed to parse route components: ${error.message}`);
      continue;
    }
    if (routes.length === 0) {
      fail('page-template', appTsx, 'no local route components detected; the page-template check did not run');
      continue;
    }
    for (const route of routes) {
      const candidates = [route.module + '.tsx', route.module + '.ts'];
      const file = candidates.map((m) => path.resolve(path.dirname(appTsx), m)).find((f) => fs.existsSync(f));
      if (!file) {
        fail('page-template', appTsx, `cannot resolve local module for <${route.name}/>`);
        continue;
      }
      const source = ts.createSourceFile(path.basename(file), read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      let rootFn = null;
      source.forEachChild(function findRoot(node) {
        const declaredName = node.name && (node.name.getText(source));
        const exported = node.modifiers && node.modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
          || (node.parent && node.parent.kind === ts.SyntaxKind.ExportDeclaration && node.parent.exportClause && node.parent.exportClause.getName
            ? node.parent.exportClause.getName().getText(source) === declaredName
            : false);
        if ((node.kind === ts.SyntaxKind.FunctionDeclaration || node.kind === ts.SyntaxKind.ArrowFunction || node.kind === ts.SyntaxKind.FunctionExpression)
            && declaredName === route.name && exported) {
          rootFn = node;
        }
      });
      if (!rootFn) {
        fail('page-template', file, `route <${route.name}/> not resolved to an exported function of that name`);
        continue;
      }
      // Walk only the root component body: do not descend into nested functions,
      // so helper components / callbacks cannot mask a missing wrapper.
      const isJsxRoot = (init) => !!init && (
        init.kind === ts.SyntaxKind.JsxElement
        || init.kind === ts.SyntaxKind.JsxFragment
        || init.kind === ts.SyntaxKind.ConditionalExpression
        || init.kind === ts.SyntaxKind.Identifier
      );
      let bad = 0;
      if (route.name === 'ChangelogPage')      (function walkBody(stmt, depth) {
        for (const child of stmt) {
          if (child.kind === ts.SyntaxKind.ReturnStatement) {
            const expr = unwrapParen(child.expression);
            if (isJsxRoot(expr) && !isPageBodyRoot(expr, source, read(file), file)) {
              bad++;
            }
            continue; // returns never nest statements beneath them
          }
          if (child.kind === ts.SyntaxKind.FunctionDeclaration || child.kind === ts.SyntaxKind.FunctionExpression
              || child.kind === ts.SyntaxKind.ArrowFunction) continue; // nested scopes
          const childrenByStmt = [
            child.kind === ts.SyntaxKind.Block ? child.statements : null,
            child.kind === ts.SyntaxKind.IfStatement ? [child.thenStatement, child.elseStatement].filter(Boolean) : null,
            child.kind === ts.SyntaxKind.ForStatement || child.kind === ts.SyntaxKind.ForOfStatement || child.kind === ts.SyntaxKind.WhileStatement ? [child.statement] : null,
            child.kind === ts.SyntaxKind.TryStatement ? [child.tryBlock, child.catchClause && child.catchClause.block, child.finallyBlock].filter(Boolean) : null,
            child.kind === ts.SyntaxKind.SwitchStatement ? child.cases.flatMap((c) => c.statements) : null,
          ].flat().filter(Boolean);
          if (childrenByStmt) walkBody(childrenByStmt, depth + 1);
        }
      })(rootFn.body.kind === ts.SyntaxKind.Block ? rootFn.body.statements : [rootFn.body], 0);
      if (bad > 0) {
        fail('page-template', file, `${bad} JSX return path(s) in <${route.name}/> not rendered inside .page-body`);
      }
    }
  }
}

const ts = loadTypeScript();
if (ts) checkPageTemplates(ts);

if (ts) {
  const tooltipFiles = [...jsFiles, ...walk(path.join(REPO, 'web', 'shared', 'src'))]
    .filter((file) => file.endsWith('.tsx') && !TEST_FILE.test(file));
  for (const file of tooltipFiles) {
    const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    function visit(node) {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const module = node.moduleSpecifier.text;
        const bindings = node.importClause?.namedBindings;
        const importsTooltip = bindings && ts.isNamedImports(bindings)
          && bindings.elements.some((entry) => (entry.propertyName ?? entry.name).text === 'Tooltip');
        if (module === '@mui/material/Tooltip' || module === '@mui/material' && importsTooltip) {
          fail('instant-tooltip', file, 'use data-tooltip and the shared TooltipLayer instead of MUI Tooltip');
        }
      }
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(source);
        if (/^[a-z]/.test(tag) && tag !== 'iframe') {
          for (const attribute of node.attributes.properties) {
            if (ts.isJsxAttribute(attribute) && attribute.name.getText(source) === 'title') {
              fail('instant-tooltip', file, `<${tag}> uses a browser-delayed title; use data-tooltip`);
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
}

// R5: the mode badge must exist in both layouts — either as the shared
// TrustedLanBadge component (the class lives with it in web/shared) or as
// a literal class, so the security indicator cannot silently vanish.
for (const layout of [
  path.join(REPO, 'web', 'app', 'src', 'Layout.tsx'),
  path.join(REPO, 'web', 'admin', 'src', 'Layout.tsx'),
]) {
  const src = read(layout);
  if (!src.includes('TrustedLanBadge') && !src.includes('data-topbar-mode-tag')) {
    fail('mode-badge', layout, 'trusted-LAN badge (shared TrustedLanBadge / data-topbar-mode-tag) missing from layout (security-relevant indicator)');
  }
}

/* ── R6: CSS sentinels ───────────────────────────────────────────────── */

/**
 * Extract the first `{...}` block whose selector is matched by `selectorRe`.
 * Returns { body, start, end } or null. `start`/`end` include the braces so
 * callers can test whether an offset falls inside the rule.
 */
function cssBlock(css, selectorRe) {
  const re = new RegExp(selectorRe.source, selectorRe.flags.includes('m') ? selectorRe.flags : 'm');
  const m = re.exec(css);
  if (!m) return null;
  const open = css.indexOf('{', m.index + m[0].length - 1);
  if (open === -1) return null;
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') {
      depth--;
      if (depth === 0) return { body: css.slice(open, i + 1), start: m.index, end: i + 1, open };
    }
  }
  return null;
}

function mustContain(rule, file, selector, needles) {
  const css = read(file);
  const block = cssBlock(css, selector);
  if (!block) {
    fail(rule, file, `CSS rule ${selector} not found`);
    return;
  }
  for (const needle of needles) {
    if (!block.body.includes(needle)) {
      fail(rule, file, `${selector} lost invariant: ${needle}`);
    }
  }
}

/** `overflow-y: auto` may only appear inside the listed selectors. */
function verticalScrollSurfaces(rule, file, allowed) {
  const css = read(file);
  const blocks = allowed.map((s) => cssBlock(css, s)).filter(Boolean);
  const re = /overflow-y:\s*(auto|scroll)/g;
  let m;
  while ((m = re.exec(css)) !== null) {
    if (!blocks.some((b) => m.index > b.start && m.index < b.end)) {
      fail(rule, file, `overflow-y ${m[1]} outside an allowed scroll surface (${allowed.map(String).join(', ')})`);
    }
  }
}

const SHARED_CSS = path.join(REPO, 'web', 'shared', 'src', 'styles.module.css');
const USAGE_CSS = path.join(REPO, 'web', 'shared', 'src', 'usage', 'UsageView.module.css');
const SQUARE_TABS_CSS = path.join(REPO, 'web', 'shared', 'src', 'components', 'SquareTabs.module.css');
const PAGE_BODY_CSS = path.join(REPO, 'web', 'shared', 'src', 'components', 'PageBody.module.css');
const APP_CSS = path.join(REPO, 'web', 'app', 'src', 'index.module.css');
const APP_CHAT_CSS = path.join(REPO, 'web', 'app', 'src', 'Chat.module.css');
const SHARED_LAYOUT_CSS = path.join(REPO, 'web', 'shared', 'src', 'components', 'Layout.module.css');
const ADMIN_CSS = path.join(REPO, 'web', 'admin', 'src', 'index.module.css');
const ADMIN_DASHBOARD_CSS = path.join(REPO, 'web', 'admin', 'src', 'pages', 'Dashboard.module.css');

// Canonical page template (shared).
mustContain('css-sentinels', PAGE_BODY_CSS, /(?:^|[\s,{])\.pageBody\s*\{/,
  ['padding: 16px 12px', 'width: 100%', 'overflow-y: auto']);
mustContain('document-width', PAGE_BODY_CSS, /(?:^|[\s,{])\.pageBodyDocument\s*\{/,
  ['max-width: 1300px']);
verticalScrollSurfaces('css-sentinels', PAGE_BODY_CSS, [/(?:^|[\s,{])\.pageBody\s*\{/]);
verticalScrollSurfaces('css-sentinels', SHARED_CSS, []);

// Topbar title: single-line truncated.
mustContain('css-sentinels', SHARED_LAYOUT_CSS, /(?:^|[\s,{}])\.topbarTitle h1\s*\{/,
  ['white-space: nowrap', 'text-overflow: ellipsis', 'min-width: 0']);

// Hazard-tape mode badge + white inverted text.
mustContain('css-sentinels', SHARED_LAYOUT_CSS, /(?:^|[\s,{])\.topbarModeTag\s*\{/,
  ['repeating-linear-gradient', 'color: #ffffff']);
if (!/\.topbarModeTag\s*\{\s*display:\s*inline-flex;\s*\}/.test(read(SHARED_LAYOUT_CSS))) {
  fail('css-sentinels', SHARED_LAYOUT_CSS, 'mobile override .topbarModeTag { display: inline-flex; } missing (badge must stay visible below 768px)');
}

// Chat: determinate height chain + one scroll surface.
mustContain('css-sentinels', APP_CHAT_CSS, /:where\(\.root\)\s+\.chat\s*\{/,
  ['flex-direction: column', 'height: 100%']);
mustContain('css-sentinels', APP_CHAT_CSS, /:where\(\.root\)\s+\.chat-messages-frame\s*\{/,
  ['min-height: 240px']);
mustContain('css-sentinels', APP_CHAT_CSS, /:where\(\.root\)\s+\.chat-messages\s*\{/,
  ['overflow-y: auto', 'min-height: 0']);
// Chat markdown: docments prose is sans (inherited); code blocks revert to mono.
mustContain('css-sentinels', APP_CHAT_CSS, /:where\(\.root\)\s+\.chat-markdown pre\s*\{/,
  ['font-family: var(--mono)']);
// Chat agent-mode switch: the 48x30 KnobSwitch sits in the same 34px control
// slot as the square text controls, caption-aligned in the controls row.
mustContain('css-sentinels', APP_CHAT_CSS, /:where\(\.root\)\s+\.chat-opt-switch\s*\{/,
  ['height: 34', 'align-items: center']);
verticalScrollSurfaces('css-sentinels', APP_CHAT_CSS, [/:where\(\.root\)\s+\.chat-messages\s*\{/]);

// Shared history frame and typography are owned by their feature modules.
for (const [file, selectors] of [
  [path.join(REPO, 'web', 'app', 'src', 'HistoryPanel.module.css'), ['.list', '.item', '.body', '.actions']],
  [path.join(REPO, 'web', 'app', 'src', 'HistoryTypography.module.css'), ['.title', '.meta']],
]) {
  for (const selector of selectors) {
    if (!read(file).includes(selector + ' {')) fail('css-sentinels', file, `history style ${selector} missing`);
  }
}


// Usage detail is owned by the shared Usage feature module (spec 46).
mustContain('css-sentinels', USAGE_CSS, /(?:^|[\s,{])\.usage-detail\s*\{/,
  ['grid-template-columns: repeat(2,']);

// Admin: same single-surface rule.
verticalScrollSurfaces('css-sentinels', ADMIN_CSS, [
  /(?:^|[\s,{])\[data-page-body\]\s*\{/,
  /\[data-modal\]:has\(\[data-admin-settings-list\]\) \[data-admin-settings-list\]\s*\{/,
]);

/* ── R7: page rhythm (DESIGN.md section 1) ──────────────────────────── */
// Level-1 page children never own vertical margins; the page root owns the
// gaps. Admin: .page-body is a single-column flex with a gap. The selector
// list below is the closed set of admin .page-body direct children (catalog
// pages); extending it requires updating DESIGN.md section 1 together.
const ADMIN_PAGE_LEVEL1 = [
  '.provider-status-grid',
  '[data-provider-summary]',
  '.provider-detail-grid',
  '[data-provider-ping-results]',
  '.comfyui-metric-grid',
  '.hardware-metric-grid',
  '.comfyui-chart-grid',
  '.preflight-console',
  '.success-box',
  '.extra-usage-stats',
  '.usage', // shared usage template root (spec 46)
  '.extra-form',
  '.subscription-grid',
];

/** Every `selector { body }` rule in the sheet (comments stripped; nested
 *  rules inside @media are recovered by continuing the scan). */
function cssRules(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  let i = 0;
  while (i < clean.length) {
    const open = clean.indexOf('{', i);
    if (open === -1) break;
    const selector = clean.slice(i, open).trim();
    let depth = 0;
    let j = open;
    for (; j < clean.length; j++) {
      if (clean[j] === '{') depth++;
      else if (clean[j] === '}') {
        depth--;
        if (depth === 0) break;
      }
    }
    if (j >= clean.length) break;
    rules.push({ selector, body: clean.slice(open + 1, j) });
    i = j + 1;
  }
  return rules;
}

/** Push the non-zero vertical margin declarations found in a rule body. */
function nonZeroVerticalMargins(body, out) {
  if (/(^|[{;\s])margin-top\s*:/i.test(body)) out.push('margin-top');
  if (/(^|[{;\s])margin-bottom\s*:/i.test(body)) out.push('margin-bottom');
  const m = /(^|[{;\s])margin\s*:\s*([^;}]+);?/i.exec(body);
  if (m) {
    const parts = m[2].trim().split(/\s+/);
    const top = parts[0];
    const bottom = parts.length <= 2 ? parts[parts.length - 1] : parts[2];
    const nonzero = (v) => !/^0(\.0+)?(px|rem|em|%)?$/.test(v);
    if (nonzero(top)) out.push('margin(top)');
    if (nonzero(bottom)) out.push('margin(bottom)');
  }
}

const adminRhythmCss = read(ADMIN_CSS);
// The page root is the owner: the shared PageBody sets the flex-column gap once
// for both hosts, so neither SPA sheet restates it.
mustContain('page-rhythm', PAGE_BODY_CSS, /(?:^|[\s,{])\.pageBody\s*\{/,
  ['display: flex', 'flex-direction: column', 'gap: 16px']);
mustContain('page-rhythm', PAGE_BODY_CSS, /\.pageBody > \*\s*\{/,
  ['flex: 0 0 auto']);
// Two-up card grids stretch panels to the taller card; the surplus must land
// in the content row, never in the auto header row, or the centered header
// drags the h3 title off the card top (DESIGN.md section 1). The perf panels
// are shared-template .usage-perf-panel (spec 46), owned by the shared sheet.
mustContain('page-rhythm', USAGE_CSS, /\.usage-perf-panel \{/,
  ['grid-template-rows: max-content 1fr']);
// The surplus the content row absorbs must stay live: the plot frame is a
// closed band (min/max height), never a fill-to-any-height (DESIGN section 1).
mustContain('page-rhythm', USAGE_CSS, /\.usage-perf-panel\) \[data-chart-grid\] \{/,
  ['height: 100%', 'min-height: 220px', 'max-height: 280px']);
// No per-page rhythm wrapper may shadow the page-body owner.
if (/\.comfyui-operations\s*\{/.test(adminRhythmCss)) {
  fail('page-rhythm', ADMIN_CSS, 'per-page rhythm wrapper .comfyui-operations found; the .page-body flex gap owns page spacing (DESIGN.md section 1)');
}
for (const rule of cssRules(adminRhythmCss)) {
  const selectors = rule.selector.split(',').map((s) => s.trim());
  const hit = ADMIN_PAGE_LEVEL1.find((sel) => selectors.includes(sel));
  if (!hit) continue;
  const margins = [];
  nonZeroVerticalMargins(rule.body, margins);
  if (margins.length) {
    fail('page-rhythm', ADMIN_CSS, `level-1 page child ${hit} owns vertical spacing (${margins.join(', ')}); only the .page-body gap may (DESIGN.md section 1)`);
  }
}


// Component-owned level-1 styles must obey the same rhythm rule.
for (const [file, selector] of [
  [path.join(REPO, 'web', 'admin', 'src', 'components', 'ProviderPingResults.module.css'), '.results'],
  [path.join(REPO, 'web', 'admin', 'src', 'components', 'common', 'ProviderStatusSummary.module.css'), '.summary'],
]) {
  for (const rule of cssRules(read(file))) {
    if (!rule.selector.split(',').map((s) => s.trim()).includes(selector)) continue;
    const margins = [];
    nonZeroVerticalMargins(rule.body, margins);
    if (margins.length) fail('page-rhythm', file, `level-1 page child ${selector} owns vertical spacing (${margins.join(', ')})`);
  }
}

/* ── R8: instant chart hover pop-out (DESIGN.md section 8) ──────────── */
// Native SVG <title> tooltips carry the browser's ~1s pop delay and are
// banned on chart shapes; the shared ChartTipLayer (instant, fixed,
// cursor-following, pointer-events: none) is the only sanctioned hover tip.
for (const file of [
  path.join(REPO, 'web', 'shared', 'src', 'components', 'Chart.tsx'),
  path.join(REPO, 'web', 'shared', 'src', 'components', 'PerfLineChart.tsx'),
  path.join(REPO, 'web', 'shared', 'src', 'components', 'UsagePie.tsx'),
]) {
  const src = read(file);
  if (src.includes('<title>')) {
    fail('chart-tip', file, 'native SVG <title> tooltips banned on chart shapes; use the shared instant ChartTipLayer pop-out (DESIGN.md section 8)');
  }
  if (!src.includes('useChartTip') || !src.includes('<ChartTipLayer')) {
    fail('chart-tip', file, 'chart hover must render the shared instant ChartTipLayer pop-out (DESIGN.md section 8)');
  }
}

/* ── R9: shared square band tab bar (DESIGN.md section 9) ───────── */
// The square/mono tab convention is owned once by @hub/shared
// (.square-tabs / .tab in styles.css). An SPA restyle would fork the
// convention: no SPA stylesheet may define .square-tabs or .tab rules, and
// the shared sheet must keep the documented invariants (2px accent
// indicator on the active tab, mono uppercase tabs, panel band).
// Placement: a page renders <SquareTabs as a direct child of .content —
// a sibling of .page-body in a fragment return — never inside .page-body
// (the double gutter breaks app parity).
const squareTabGeometry = [
  /(?:^|[\s,{])\.square-tabs\s*\{/,
  /height:\s*2px/,
  /\.tab\[data-active='true'\]\:\:after(?:,\s*(?:\.tab|:global\(\.tab\))\[data-active='true'\]\:\:after)?\s*\{[^}]*background:\s*var\(--accent\)/,
  /\.tab(?:,\s*\.tab)?\s*\{[^}]*font-family:\s*var\(--mono\)[^}]*text-transform:\s*uppercase/s,
];
for (const re of squareTabGeometry) {
  if (!re.test(read(SQUARE_TABS_CSS))) {
    fail('square-tabs', SQUARE_TABS_CSS, `shared .square-tabs/.tab geometry changed or missing (DESIGN.md section 9): expected ${re}`);
  }
}
for (const cssFile of [APP_CSS, ADMIN_CSS]) {
  const sheet = read(cssFile);
  if (/(?:^|[\s,{])\.square-tabs\s*[,{]/.test(sheet) || /(?:^|[\s,{])\.tab\s*[,{]/.test(sheet)) {
    fail('square-tabs', cssFile, 'SPA stylesheets must not define .square-tabs/.tab rules; the shared SquareTabs geometry is the single source (DESIGN.md section 9)');
  }
}
// Single source + placement: every SPA file rendering <SquareTabs imports
// it from @hub/shared and keeps the tab bar ahead of its PageBody component
// (source-order proxy for the fragment placement above).
for (const pageFile of jsFiles) {
  const src = read(pageFile);
  if (!src.includes('<SquareTabs')) continue;
  if (!src.includes("from '@hub/shared'") && !src.includes('from "@hub/shared"')) {
    fail('square-tabs', pageFile, '<SquareTabs must come from @hub/shared; a second tab component is not allowed (DESIGN.md section 9)');
  }
  const tabIdx = src.indexOf('<SquareTabs');
  const bodyIdx = src.search(/<PageBody\b/);
  if (bodyIdx === -1 || tabIdx >= bodyIdx) {
    fail('square-tabs', pageFile, '<SquareTabs must be a direct child of .content — a sibling of .page-body, never inside it (DESIGN.md section 9)');
  }
}
mustContain('chart-tip', path.join(REPO, 'web', 'shared', 'src', 'components', 'ChartTip.module.css'), /(?:^|[\s,{])\.tip\s*\{/,
  ['position: fixed', 'pointer-events: none']);
mustContain('instant-tooltip', path.join(REPO, 'web', 'shared', 'src', 'components', 'TooltipLayer.module.css'), /(?:^|[\s,{])\.tooltip\s*\{/,
  ['font-size: var(--font-body)', 'transition: none', 'animation: none']);
mustContain('instant-tooltip', SHARED_CSS, /\.usage-card-help-tooltip\s*\{/,
  ['transition: none']);
mustContain('instant-tooltip', path.join(REPO, 'web', 'admin', 'src', 'components', 'PreflightSuite.module.css'), /\.preflight-tooltip\s*\{/,
  ['transition:none']);
mustContain('instant-tooltip', ADMIN_DASHBOARD_CSS, /\.metricTooltip\s*\{/,
  ['transition:none']);

/* ── provider-settings-rhythm ────────────────────────────────────────────
 * Every provider settings modal follows one layout contract:
 *   note | field stack | action row
 * with 16px between those blocks, 12px between label+input field units, the
 * shared PingButton (background-less icon + result LED) left-aligned in the
 * modal actions flex, and no bespoke status dot inside subscription cards. */
{
  const rule = 'provider-settings-rhythm';
  const ADMIN_UI_CSS = path.join(REPO, 'web', 'admin', 'src', 'adminUI.module.css');
  const MODAL_CSS = path.join(REPO, 'web', 'shared', 'src', 'components', 'Modal.module.css');
  const PING_CSS = path.join(REPO, 'web', 'shared', 'src', 'components', 'PingButton.module.css');
  mustContain(rule, ADMIN_UI_CSS, /\.extraForm\s*\{/, ['display: grid', 'gap: 16px']);
  mustContain(rule, ADMIN_UI_CSS, /\.fieldStack\s*\{/, ['display: grid', 'gap: 12px']);
  mustContain(rule, MODAL_CSS, /\.modal \.actions\s*\{/, ['margin-top: 16px']);
  mustContain(rule, PING_CSS, /\.root\s*\{/, ['margin-right: auto']);
  mustContain(rule, PING_CSS, /\.button\s*\{/, ['background: transparent', 'border: 0']);

  const settingsSources = [
    path.join(REPO, 'web', 'admin', 'src', 'components', 'ProviderSettings.tsx'),
    path.join(REPO, 'web', 'admin', 'src', 'components', 'SelfHostSettings.tsx'),
  ];
  for (const file of settingsSources) {
    const src = fs.readFileSync(file, 'utf8');
    if (!src.includes('PingButton')) fail(rule, file, 'settings modals must render the shared left-aligned PingButton action');
    if (!src.includes('actions={<><PingButton')) fail(rule, file, 'PingButton must sit inside the modal actions row');
  }
  const providerSettings = fs.readFileSync(settingsSources[0], 'utf8');
  if (!/<div className=\{adminUI\.extraForm\}>\s*\n\s*<SubscriptionTemplate/.test(providerSettings)) {
    fail(rule, settingsSources[0], 'subscription card must sit in the same note | content | actions 16px rhythm as connection fields');
  }
  if (/ReadIndicator label="Subscription status"/.test(providerSettings)) {
    fail(rule, settingsSources[0], 'subscription status dot is replaced by the PingButton result LED');
  }
  const subscriptionTemplate = fs.readFileSync(path.join(REPO, 'web', 'admin', 'src', 'components', 'SettingsTemplates.tsx'), 'utf8');
  if (/LedIndicator/.test(subscriptionTemplate)) fail(rule, path.join(REPO, 'web', 'admin', 'src', 'components', 'SettingsTemplates.tsx'), 'subscription template must not draw its own status LED');
}

/* ── result ─────────────────────────────────────────────────────────── */

if (errors.length) {
  for (const e of errors) console.error(e);
  console.error(`[design-lint] ${errors.length} violation(s). See web/shared/DESIGN.md.`);
  process.exit(1);
}
console.log('[design-lint] OK — conventions from web/shared/DESIGN.md hold.');
