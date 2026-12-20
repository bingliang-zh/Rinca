#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const ts = require(require.resolve('typescript', { paths: [path.join(root, 'server')] }));
const methods = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'all', 'route', 'use']);
const pathFile = path.join(root, 'server/src/paths.ts');
function objectValue(node) { return ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node) ? objectValue(node.expression) : node; }
function staticString(node, constants) {
  if (!node) return undefined;
  node = objectValue(node);
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isIdentifier(node)) return constants.get(node.text);
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) return constants.get(`${node.expression.text}.${node.name.text}`);
  if (ts.isTemplateExpression(node)) {
    let result = node.head.text;
    for (const part of node.templateSpans) {
      const value = staticString(part.expression, constants);
      if (value === undefined) return undefined;
      result += value + part.literal.text;
    }
    return result;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticString(node.left, constants), right = staticString(node.right, constants);
    return left === undefined || right === undefined ? undefined : left + right;
  }
  return undefined;
}
function sourceConstants(source) {
  const values = new Map();
  for (const statement of source.statements) if (ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const)) {
    for (const declaration of statement.declarationList.declarations) if (ts.isIdentifier(declaration.name)) {
      const value = staticString(declaration.initializer, values);
      if (value !== undefined) values.set(declaration.name.text, value);
      const initializer = declaration.initializer && objectValue(declaration.initializer);
      if (initializer && ts.isObjectLiteralExpression(initializer)) for (const prop of initializer.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
        const member = staticString(prop.initializer, values);
        if (member !== undefined) values.set(`${declaration.name.text}.${prop.name.text}`, member);
      }
    }
  }
  return values;
}
// Only expand a local const arrow factory with one static argument and an
// object-literal body. Arbitrary functions and dynamic arguments fail closed.
function pathFactory(node, source, constants) {
  if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression) || node.arguments.length !== 1) return undefined;
  const argument = staticString(node.arguments[0], constants);
  if (argument === undefined) return undefined;
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const decl of statement.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || decl.name.text !== node.expression.text || !decl.initializer || !ts.isArrowFunction(decl.initializer)) continue;
      const factory = decl.initializer;
      if (factory.parameters.length !== 1 || !ts.isIdentifier(factory.parameters[0].name) || factory.parameters[0].dotDotDotToken || factory.parameters[0].initializer) return undefined;
      const body = objectValue(factory.body);
      if (!ts.isObjectLiteralExpression(body)) return undefined;
      const scoped = new Map(constants);
      scoped.set(factory.parameters[0].name.text, argument);
      return { body, constants: scoped };
    }
  }
  return undefined;
}
function declarations(text, file) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const paths = new Set(), errors = [], constants = sourceConstants(source);
  function visitObject(obj, prefix, scope = constants) {
    let last = '';
    for (const prop of obj.properties) {
      if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
        errors.push(`${file}:${source.getLineAndCharacterOfPosition(prop.getStart(source)).line + 1}: path entries must be named properties`); continue;
      }
      const key = prop.name.text, current = prefix ? `${prefix}.${key}` : key;
      if (last && last >= key) errors.push(`${file}:${source.getLineAndCharacterOfPosition(prop.getStart(source)).line + 1}: ${current} is not in alphabetical order`);
      last = key;
      const value = objectValue(prop.initializer);
      if (ts.isObjectLiteralExpression(value)) visitObject(value, current, scope);
      else if (pathFactory(value, source, scope)) {
        const factory = pathFactory(value, source, scope);
        visitObject(factory.body, current, factory.constants);
      }
      else if (staticString(value, scope) !== undefined) {
        const resolved = staticString(value, scope);
        paths.add(current);
        const group = current.split('.')[0];
        const catalog = /^api\.(chat|image|tts)\.history(?:\.|$)/.exec(current);
        const media = /^api\.(image|tts|comfyui)\./.exec(current);
        const prefix = catalog ? `/api/${catalog[1]}/history` : media ? `/api/${media[1]}` : !current.includes('.') || ['server', 'health'].includes(group) ? '' : ['admin', 'api', 'app', 'downloads', 'imagegen'].includes(group) ? `/${group}` : `/api/${group}`;
        if (!resolved.startsWith('/') || (prefix && resolved !== prefix && !resolved.startsWith(`${prefix}/`))) errors.push(`${file}:${source.getLineAndCharacterOfPosition(prop.getStart(source)).line + 1}: ${current} must be a full path under ${prefix || '/'}`);
        if (/^\/api\/(?:[:]provider\/)?v1(?:\/|$)/.test(resolved) && ![...v1Allowed].some(item => item.endsWith(` ${resolved.replace(/^\/api\/(?:[:]provider\/)?v1/, '')}`))) errors.push(`${file}:${source.getLineAndCharacterOfPosition(prop.getStart(source)).line + 1}: forbidden v1 path ${resolved}`);
      }
      else errors.push(`${file}:${source.getLineAndCharacterOfPosition(prop.getStart(source)).line + 1}: ${current} must be a statically resolvable path`);
    }
  }
  for (const statement of source.statements) if (ts.isVariableStatement(statement) && statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) for (const decl of statement.declarationList.declarations) {
    if (ts.isIdentifier(decl.name) && decl.name.text === 'paths' && decl.initializer && ts.isObjectLiteralExpression(objectValue(decl.initializer))) visitObject(objectValue(decl.initializer), '');
    if (ts.isIdentifier(decl.name) && decl.name.text === 'pathBase' && decl.initializer && ts.isObjectLiteralExpression(objectValue(decl.initializer))) {
      let last = '';
      for (const prop of objectValue(decl.initializer).properties) {
        if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
          errors.push(`${file}:${source.getLineAndCharacterOfPosition(prop.getStart(source)).line + 1}: pathBase entries must be named properties`); continue;
        }
        const key = prop.name.text;
        if (last && last >= key) errors.push(`${file}:${source.getLineAndCharacterOfPosition(prop.getStart(source)).line + 1}: pathBase.${key} is not in alphabetical order`);
        last = key;
      }
    }
  }
  if (!paths.size) errors.push(`${file}: exported paths object missing or empty`);
  return { paths, errors };
}
// Resolve direct Router() exports, including default exports and local aliases.
// Wrapper-created routers, re-exports, and dynamic registrations are outside this static check.
function exportedRouters(file) {
  if (!fs.existsSync(file)) return new Set();
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const locals = new Set(), exports = new Set();
  for (const statement of source.statements) if (ts.isVariableStatement(statement)) {
    for (const decl of statement.declarationList.declarations) if (ts.isIdentifier(decl.name) && decl.initializer && ts.isCallExpression(decl.initializer) && /^(Router|express\.Router)$/.test(decl.initializer.expression.getText(source))) {
      locals.add(decl.name.text);
      if (statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) exports.add(decl.name.text);
    }
  }
  for (const statement of source.statements) {
    if (ts.isExportAssignment(statement) && ts.isIdentifier(statement.expression) && locals.has(statement.expression.text)) exports.add('default');
    if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const entry of statement.exportClause.elements) if (locals.has((entry.propertyName || entry.name).text)) exports.add(entry.name.text);
    }
  }
  return exports;
}
function exportedBases(file) {
  if (!fs.existsSync(file)) return new Set();
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const constants = sourceConstants(source), names = new Set();
  for (const statement of source.statements) if (ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const) && statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
    for (const declaration of statement.declarationList.declarations) if (ts.isIdentifier(declaration.name)) {
      if (/_BASE$/.test(declaration.name.text) && constants.get(declaration.name.text)?.startsWith('/')) names.add(declaration.name.text);
      if (declaration.name.text === 'pathBase') for (const [key, value] of constants) if (key.startsWith('pathBase.') && value.startsWith('/')) names.add(key);
    }
  }
  return names;
}
function routeCalls(text, file, knownPaths, expectedFile = pathFile) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true), routers = new Set(), imports = new Set(), baseImports = new Set(), baseObjects = new Set(), importedRouters = new Set(), errors = [];
  const bases = exportedBases(expectedFile);
  for (const statement of source.statements) if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text.startsWith('.')) {
    const target = path.resolve(path.dirname(file), statement.moduleSpecifier.text);
    const b = statement.importClause?.namedBindings;
    const exported = exportedRouters(`${target}.ts`);
    if (statement.importClause?.name && exported.has('default')) importedRouters.add(statement.importClause.name.text);
    if (b && ts.isNamedImports(b)) for (const e of b.elements) if (exported.has((e.propertyName || e.name).text)) importedRouters.add(e.name.text);
    if (target !== expectedFile.replace(/\.ts$/, '')) continue;
    if (b && ts.isNamedImports(b)) for (const e of b.elements) {
      const name = (e.propertyName || e.name).text;
      if (name === 'paths') imports.add(e.name.text);
      if (bases.has(name)) baseImports.add(e.name.text);
      if (name === 'pathBase') baseObjects.add(e.name.text);
    }
  }
  function discover(n) {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isCallExpression(n.initializer) && /^(express|Router|express\.Router)$/.test(n.initializer.expression.getText(source))) routers.add(n.name.text);
    ts.forEachChild(n, discover);
  }
  discover(source);
  function validBase(n) {
    if (ts.isIdentifier(n)) return baseImports.has(n.text);
    return ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && baseObjects.has(n.expression.text) && bases.has(`pathBase.${n.name.text}`);
  }
  function valid(n) {
    if (validBase(n)) return true;
    if (ts.isArrayLiteralExpression(n)) return n.elements.length > 0 && n.elements.every(valid);
    const segments = [];
    while (ts.isPropertyAccessExpression(n)) { segments.unshift(n.name.text); n = n.expression; }
    return ts.isIdentifier(n) && imports.has(n.text) && knownPaths.has(segments.join('.'));
  }
  function walk(n) {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ts.isIdentifier(n.expression.expression) && methods.has(n.expression.name.text)) {
      const receiver = n.expression.expression.text, method = n.expression.name.text, arg = n.arguments[0];
      if (arg && (routers.has(receiver) || /router$/i.test(receiver))) {
        if (method === 'use' && (!ts.isIdentifier(arg) || validBase(arg)) && n.arguments.slice(1).some(item => ts.isIdentifier(item) && (importedRouters.has(item.text) || routers.has(item.text)))) errors.push(`${file}:${source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1}: routers must be mounted at root`);
        // use(handler) and app.get(setting) do not register paths.
        const middlewareOnly = method === 'use' && (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg) || ts.isCallExpression(arg) || (ts.isIdentifier(arg) && n.arguments.length === 1));
        const settingRead = method === 'get' && n.arguments.length === 1;
        if (!middlewareOnly && !settingRead && !valid(arg) && !(method === 'use' && validBase(arg))) errors.push(`${file}:${source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1}: ${method.toUpperCase()} ${arg.getText(source)}`);
      }
    }
    ts.forEachChild(n, walk);
  }
  walk(source);
  return errors;
}
function scan(dir, knownPaths) {
  const errors = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, e.name);
    if (e.isDirectory()) errors.push(...scan(file, knownPaths));
    else if (e.name.endsWith('.ts') && !/\.(test|spec)\.ts$/.test(e.name) && file !== pathFile) errors.push(...routeCalls(fs.readFileSync(file, 'utf8'), file, knownPaths));
  }
  return errors;
}
const v1Methods = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'all']);
function collectRoutes(entry) {
  const routes = new Set();
  const seen = new Set();
  function visit(file, receiver, prefix) {
    const key = `${file}:${receiver}:${prefix}`;
    if (seen.has(key)) throw new Error(`Recursive router mount: ${key}`);
    seen.add(key);
    const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const imports = new Map();
    const apiPaths = new Map();
    for (const s of source.statements) {
      if (!ts.isImportDeclaration(s) || !s.importClause || !s.moduleSpecifier.text.startsWith('.')) continue;
      const target = path.resolve(path.dirname(file), s.moduleSpecifier.text) + '.ts';
      if (fs.existsSync(target) && s.importClause.namedBindings && ts.isNamedImports(s.importClause.namedBindings)) {
        const importedSource = ts.createSourceFile(target, fs.readFileSync(target, 'utf8'), ts.ScriptTarget.Latest, true);
        const constants = sourceConstants(importedSource);
        function readObject(node, prefix, scope = constants) {
          node = objectValue(node);
          const value = staticString(node, scope);
          if (value !== undefined) { apiPaths.set(prefix, value); return; }
          const factory = pathFactory(node, importedSource, scope);
          if (factory) { readObject(factory.body, prefix, factory.constants); return; }
          if (ts.isObjectLiteralExpression(node)) for (const prop of node.properties) {
            if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) readObject(prop.initializer, `${prefix}.${prop.name.text}`, scope);
          }
        }
        for (const binding of s.importClause.namedBindings.elements) {
          const name = (binding.propertyName || binding.name).text;
          for (const statement of importedSource.statements) if (ts.isVariableStatement(statement)) for (const decl of statement.declarationList.declarations) {
            if (ts.isIdentifier(decl.name) && decl.name.text === name && decl.initializer) readObject(decl.initializer, binding.name.text);
          }
        }
      }
      if (s.importClause.name) imports.set(s.importClause.name.text, [target, 'default']);
      const bindings = s.importClause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) for (const e of bindings.elements) imports.set(e.name.text, [target, (e.propertyName || e.name).text]);
    }
    if (receiver === 'default') {
      const exp = source.statements.find(s => ts.isExportAssignment(s) && ts.isIdentifier(s.expression));
      if (!exp) throw new Error(`Cannot resolve default router in ${file}`);
      receiver = exp.expression.text;
    }
    function walk(node) {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === receiver) {
        const method = node.expression.name.text;
        const args = node.arguments;
        if (v1Methods.has(method) || method === 'use') {
          const first = args[0];
          const paths = first && apiPaths.has(first.getText(source)) ? [apiPaths.get(first.getText(source))] : first && ts.isStringLiteralLike(first) ? [first.text] : first && ts.isArrayLiteralExpression(first) && first.elements.every(ts.isStringLiteralLike) ? first.elements.map(e => e.text) : [];
          if (v1Methods.has(method) && !paths.length && (prefix === '/api/v1' || prefix.startsWith('/api/v1/'))) throw new Error(`Dynamic route in ${file}:${source.getLineAndCharacterOfPosition(node.pos).line + 1}`);
          if (method === 'use' && first && ts.isIdentifier(first) && imports.has(first.text)) {
            const [target, name] = imports.get(first.text);
            if (exportedRouters(target).has(name)) visit(target, name, prefix);
          }
          for (const part of paths) {
            const full = (prefix + part).replace(/\/$/, '') || '/';
            if (v1Methods.has(method) && /^\/api\/(?:[:]provider\/)?v1(?:\/|$)/.test(full)) routes.add(`${method.toUpperCase()} ${full}`);
            if (method === 'use') for (const arg of args.slice(1)) {
              if (ts.isIdentifier(arg) && !imports.has(arg.text) && (full === '/api/v1' || full.startsWith('/api/v1/')) && new RegExp(`\\b(?:const|let)\\s+${arg.text}\\s*=\\s*(?:express\\.)?Router\\s*\\(`).test(source.text)) visit(file, arg.text, full);
              if (ts.isIdentifier(arg) && imports.has(arg.text) && (full === '/api/v1' || full.startsWith('/api/v1/'))) {
                const [target, name] = imports.get(arg.text);
                // Imported middleware is not a router. Only follow modules exporting a Router instance.
                if (!fs.existsSync(target)) continue;
                const text = fs.readFileSync(target, 'utf8');
                if (/\bRouter\s*\(/.test(text)) visit(target, name, full);
              }
            }
          }
        }
      }
      ts.forEachChild(node, walk);
    }
    walk(source);
    seen.delete(key);
  }
  visit(entry, 'app', '');
  return [...routes].sort();
}
const v1Allowed = new Set([
  'GET /models',
  'POST /messages',
  'POST /chat/completions',
  'POST /responses',
  'POST /alpha/search',
]);
function violations(routes) {
  return routes.filter(route => {
    const match = /^(\S+) \/api\/(?:[:](?:provider)\/)?v1(\/.*)?$/.exec(route);
    return match && !v1Allowed.has(`${match[1]} ${match[2] || ''}`);
  });
}
if (require.main === module) {
  try {
    const routes = collectRoutes(path.join(root, 'server/src/server.ts'));
    const parsed = declarations(fs.readFileSync(pathFile, 'utf8'), pathFile);
    const errors = [...parsed.errors, ...scan(path.join(root, 'server/src'), parsed.paths),
      ...violations(routes).map(route => `Forbidden v1 endpoint: ${route}`)];
    if (errors.length) { console.error(errors.join('\n')); console.error(`Route path lint: ${errors.length} violation(s).`); process.exitCode = 1; }
    else console.log('Route path lint passed.');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { declarations, routeCalls, collectRoutes, violations };
