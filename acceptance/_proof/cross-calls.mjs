// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const ACC = path.join(ROOT, 'acceptance');
const CONTRACTS = path.join(ACC, 'contracts');
const args = new Set(process.argv.slice(2));

const index = JSON.parse(fs.readFileSync(path.join(CONTRACTS, 'index.json'), 'utf8'));
const tools = index.tools;
const known = (name) => Object.prototype.hasOwnProperty.call(tools, name);
const moduleOf = (name) => (known(name) ? tools[name].module : '?');

const contracts = new Map();
for (const file of fs.readdirSync(CONTRACTS).filter((f) => f.endsWith('.ts')).sort()) {
  const mod = await import(pathToFileURL(path.join(CONTRACTS, file)).href);
  for (const [exportName, value] of Object.entries(mod)) {
    if (value && typeof value === 'object' && typeof value.name === 'string' && value.input && value.output && value.errors) {
      if (!contracts.has(value.name)) contracts.set(value.name, []);
      contracts.get(value.name).push({ file, exportName, contract: value });
    }
  }
}

function keysOf(schema, seen = new Set()) {
  if (!schema || seen.has(schema)) return null;
  seen.add(schema);
  const def = schema.def ?? schema._def;
  if (!def) return null;
  switch (def.type) {
    case 'object': {
      const out = new Map();
      for (const [k, v] of Object.entries(schema.shape)) out.set(k, !v.safeParse(undefined).success);
      return out;
    }
    case 'pipe':
      return def.in?.def?.type === 'transform' ? keysOf(def.out, seen) : (keysOf(def.in, seen) ?? keysOf(def.out, seen));
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'readonly':
    case 'catch':
      return keysOf(def.innerType, seen);
    case 'lazy':
      return keysOf(def.getter(), seen);
    case 'union': {
      const maps = def.options.map((option) => keysOf(option, seen)).filter(Boolean);
      if (!maps.length) return null;
      const out = new Map();
      for (const k of maps) for (const [key, required] of k) out.set(key, (out.get(key) ?? true) && required);
      for (const k of maps) for (const key of out.keys()) if (!k.has(key)) out.set(key, false);
      return out;
    }
    case 'intersection': {
      const a = keysOf(def.left, seen);
      const b = keysOf(def.right, seen);
      if (!a && !b) return null;
      return new Map([...(a ?? []), ...(b ?? [])]);
    }
    default:
      return null;
  }
}

function keysOfAll(schemas) {
  const maps = schemas.map((s) => keysOf(s)).filter(Boolean);
  if (!maps.length) return null;
  const out = new Map();
  for (const m of maps) for (const [k, required] of m) out.set(k, (out.get(k) ?? true) && required);
  for (const m of maps) for (const k of out.keys()) if (!m.has(k)) out.set(k, false);
  return out;
}

const configPath = path.join(ROOT, 'tests', 'tsconfig.json');
const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} });
const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
const checker = program.getTypeChecker();

const rel = (file) => path.relative(ROOT, file);
const inAcceptance = (file) => file.startsWith(ACC + path.sep) && !file.startsWith(CONTRACTS + path.sep) && !file.includes(`${path.sep}_proof${path.sep}`);
const inContracts = (file) => file.startsWith(CONTRACTS + path.sep);
const sourceFiles = program.getSourceFiles().filter((sf) => inAcceptance(sf.fileName));

function resolved(symbol) {
  if (!symbol) return undefined;
  return symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

function contractName(decl) {
  if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer) return undefined;
  let init = decl.initializer;
  while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init) || ts.isParenthesizedExpression(init)) init = init.expression;
  if (!ts.isCallExpression(init) || !ts.isIdentifier(init.expression) || init.expression.text !== 'contract') return undefined;
  const arg = init.arguments[0];
  if (!arg || !ts.isObjectLiteralExpression(arg)) return undefined;
  for (const p of arg.properties) {
    if (ts.isPropertyAssignment(p) && p.name.getText() === 'name' && ts.isStringLiteral(p.initializer)) return p.initializer.text;
  }
  return undefined;
}

function declOf(node) {
  const symbol = resolved(checker.getSymbolAtLocation(node));
  return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
}

function contractOf(expr) {
  if (!expr) return undefined;
  while (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) expr = expr.expression;
  if (ts.isIdentifier(expr)) return contractName(declOf(expr));
  if (ts.isPropertyAccessExpression(expr)) return contractName(declOf(expr.name));
  return undefined;
}

function toolNameOf(expr) {
  if (!expr) return undefined;
  while (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr)) expr = expr.expression;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'name') return contractOf(expr.expression);
  if (ts.isIdentifier(expr)) {
    const decl = declOf(expr);
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer && ts.isStringLiteral(decl.initializer)) return decl.initializer.text;
  }
  return undefined;
}

const memo = new Map();
const FUNCTION_LIKE = (d) =>
  ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d) || ((ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d)) && d.initializer !== undefined);

function reach(node, out, stack) {
  const visit = (n) => {
    if (ts.isTypeNode(n) || ts.isTypeAliasDeclaration(n) || ts.isInterfaceDeclaration(n)) return;
    if (ts.isIfStatement(n) && /registry\.(get|has)/.test(n.expression.getText())) {
      if (n.elseStatement) visit(n.elseStatement);
      return;
    }
    if (ts.isConditionalExpression(n) && /registry\.(get|has)/.test(n.condition.getText())) {
      visit(n.whenFalse);
      return;
    }
    if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && known(n.text)) {
      const call = n.parent;
      if (call && ts.isCallExpression(call) && call.arguments[0] === n && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'call') out.add(n.text);
    }
    if (ts.isIdentifier(n)) {
      const decl = declOf(n);
      if (decl) {
        const file = decl.getSourceFile().fileName;
        const name = inContracts(file) ? contractName(decl) : undefined;
        if (name) out.add(name);
        else if (inAcceptance(file) && FUNCTION_LIKE(decl) && !stack.has(decl) && !(decl.pos <= n.pos && n.end <= decl.end)) {
          for (const t of reachOf(decl, stack)) out.add(t);
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
}

function reachOf(decl, stack = new Set()) {
  if (memo.has(decl)) return memo.get(decl);
  stack.add(decl);
  const out = new Set();
  reach(ts.isVariableDeclaration(decl) || ts.isPropertyAssignment(decl) ? decl.initializer : decl, out, stack);
  stack.delete(decl);
  memo.set(decl, out);
  return out;
}

const features = new Map();
for (const file of fs.readdirSync(path.join(ROOT, 'features')).filter((f) => f.endsWith('.json'))) {
  const list = JSON.parse(fs.readFileSync(path.join(ROOT, 'features', file), 'utf8'));
  for (const f of list.features) features.set(f.id, { module: list.module, tools: f.tools, steps: new Map(f.acceptance.map((s) => [s.id, s])) });
}

const steps = [];
const warnings = [];
for (const sf of sourceFiles.filter((s) => s.fileName.endsWith('.spec.ts'))) {
  const exp = sf.statements.find((s) => ts.isExportAssignment(s) && !s.isExportEquals);
  if (!exp) continue;
  let obj = exp.expression;
  while (ts.isSatisfiesExpression(obj) || ts.isAsExpression(obj) || ts.isParenthesizedExpression(obj)) obj = obj.expression;
  if (!ts.isObjectLiteralExpression(obj)) {
    warnings.push(`${rel(sf.fileName)}: default export is not an object literal`);
    continue;
  }
  const mod = await import(pathToFileURL(sf.fileName).href);
  const uses = mod.uses ?? {};
  const pending = mod.pending ?? {};
  for (const p of obj.properties) {
    let key;
    let body;
    if (ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) {
      key = ts.isStringLiteral(p.name) || ts.isIdentifier(p.name) ? p.name.text : ts.isComputedPropertyName(p.name) ? toolNameOf(p.name.expression) : undefined;
      body = ts.isPropertyAssignment(p) ? p.initializer : p;
    } else if (ts.isSpreadAssignment(p)) {
      const reached = new Set();
      reach(p.expression, reached, new Set());
      const literalKeys = new Set(obj.properties.filter((q) => !ts.isSpreadAssignment(q)).map((q) => q.name?.getText().replace(/^'|'$/g, '')));
      for (const k of Object.keys(mod.default)) if (!literalKeys.has(k)) steps.push({ file: rel(sf.fileName), key: k, reached, uses: uses[k] ?? [], pending: pending[k] });
      continue;
    }
    if (!key || !body) {
      warnings.push(`${rel(sf.fileName)}: a binding key the script cannot read: ${p.getText().slice(0, 60)}`);
      continue;
    }
    const reached = new Set();
    reach(body, reached, new Set());
    steps.push({ file: rel(sf.fileName), key, reached, uses: uses[key] ?? [], pending: pending[key] });
  }
}

const missing = [];
for (const s of steps) {
  const fid = s.key.slice(0, s.key.lastIndexOf('.'));
  const feature = features.get(fid);
  if (!feature) {
    warnings.push(`${s.file}#${s.key}: no such feature`);
    continue;
  }
  s.module = feature.module;
  const declared = new Set([...feature.tools, ...s.uses]);
  for (const t of s.reached) {
    if (declared.has(t)) continue;
    missing.push({ file: s.file, key: s.key, tool: t, owner: moduleOf(t), other: moduleOf(t) !== feature.module });
  }
}

const issues = [];
const checked = { inputs: 0, outputs: 0, errors: 0 };
const CODES = new Set(['invalid_input', 'unauthenticated', 'forbidden', 'approval_required', 'closed_to_surface', 'not_found', 'unknown_tool', 'operation_conflict', 'operation_in_progress', 'quota_exceeded', 'internal']);
const GENERIC = new Set(['forbidden', 'not_found', 'unauthenticated', 'operation_conflict', 'operation_in_progress', 'closed_to_surface']);
const where = (node) => {
  const sf = node.getSourceFile();
  const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
  return `${rel(sf.fileName)}:${line + 1}`;
};
const fileModule = (node) => rel(node.getSourceFile().fileName).split(path.sep)[1];

function propsOfType(type) {
  const names = new Set();
  const types = type.isUnion() ? type.types : [type];
  for (const t of types) for (const p of checker.getApparentType(t).getProperties()) names.add(p.name);
  return names;
}

function toolCall(call) {
  if (!ts.isCallExpression(call)) return undefined;
  if (ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'call' && call.arguments.length >= 1) {
    const tool = toolNameOf(call.arguments[0]);
    if (tool && known(tool)) return { tool, input: call.arguments[1], loose: true };
  }
  for (let i = 0; i < call.arguments.length; i++) {
    const tool = contractOf(call.arguments[i]);
    if (tool) return { tool, input: call.arguments[i + 1], loose: false };
  }
  return undefined;
}

function unwrapAwait(e) {
  while (e && (ts.isAwaitExpression(e) || ts.isParenthesizedExpression(e) || ts.isAsExpression(e))) e = e.expression;
  return e;
}

function outcomeTool(expr) {
  const e = unwrapAwait(expr);
  if (!e) return undefined;
  if (ts.isCallExpression(e)) return toolCall(e);
  if (ts.isIdentifier(e)) {
    const decl = declOf(e);
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer) return outcomeTool(decl.initializer);
  }
  return undefined;
}

function checkInput(site, tool, input) {
  const list = contracts.get(tool);
  if (!list || !input) return;
  const accepts = keysOfAll(list.map((c) => c.contract.input));
  if (!accepts) return;
  checked.inputs++;
  const e = unwrapAwait(input);
  const type = checker.getTypeAtLocation(e);
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return;
  const given = propsOfType(type);
  const unknownKeys = [...given].filter((k) => !accepts.has(k));
  if (unknownKeys.length) issues.push({ kind: 'input-unknown', at: where(site), tool, owner: moduleOf(tool), from: fileModule(site), detail: unknownKeys.join(', ') });
  if (ts.isObjectLiteralExpression(e)) {
    const absent = [...accepts].filter(([k, required]) => required && !given.has(k)).map(([k]) => k);
    if (absent.length) issues.push({ kind: 'input-missing', at: where(site), tool, owner: moduleOf(tool), from: fileModule(site), detail: absent.join(', ') });
  }
}

function visitCalls(node) {
  if (ts.isCallExpression(node)) {
    const tc = toolCall(node);
    if (tc && tc.input && (tc.loose || ts.isObjectLiteralExpression(unwrapAwait(tc.input)))) checkInput(node, tc.tool, tc.input);
    if (tc && !contracts.has(tc.tool)) issues.push({ kind: 'no-contract', at: where(node), tool: tc.tool, owner: moduleOf(tc.tool), from: fileModule(node), detail: 'called, but no contract pins it' });
    const callee = node.expression;
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'done' && node.typeArguments?.length && node.arguments[0]) {
      const from = outcomeTool(node.arguments[0]);
      const list = from && contracts.get(from.tool);
      if (list) {
        const out = keysOfAll(list.map((c) => c.contract.output));
        const read = propsOfType(checker.getTypeFromTypeNode(node.typeArguments[0]));
        checked.outputs++;
        const extra = out ? [...read].filter((k) => !out.has(k)) : [];
        if (extra.length) issues.push({ kind: 'output-unknown', at: where(node), tool: from.tool, owner: moduleOf(from.tool), from: fileModule(node), detail: extra.join(', ') });
      }
    }
    let outcome;
    let code;
    if (ts.isIdentifier(callee) && callee.text === 'refused' && node.arguments.length >= 3) [outcome, code] = [node.arguments[1], node.arguments[2]];
    else if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'refused' && node.arguments.length >= 2) [outcome, code] = [node.arguments[0], node.arguments[1]];
    else if (ts.isIdentifier(callee) && callee.text === 'unknownField' && node.arguments.length >= 2) [outcome, code] = [node.arguments[1], undefined];
    else {
      const codeArg = node.arguments.find((a) => ts.isStringLiteral(a) && CODES.has(a.text));
      const outcomeArg = codeArg && node.arguments.find((a) => a !== codeArg && outcomeTool(a));
      if (codeArg && outcomeArg) [outcome, code] = [outcomeArg, codeArg];
    }
    if (outcome) {
      const codeText = code ? toolNameOf(code) : 'invalid_input';
      const from = outcomeTool(outcome);
      const list = from && contracts.get(from.tool);
      if (codeText && list) checked.errors++;
      if (codeText && list && !GENERIC.has(codeText)) {
        const listed = new Set(list.flatMap((c) => Object.keys(c.contract.errors)));
        if (!listed.has(codeText)) issues.push({ kind: 'error-unlisted', at: where(node), tool: from.tool, owner: moduleOf(from.tool), from: fileModule(node), detail: `${codeText} (contract lists ${[...listed].join(', ') || 'none'})` });
      }
    }
  }
  ts.forEachChild(node, visitCalls);
}
for (const sf of sourceFiles) visitCalls(sf);

const cross = (i) => i.from === '_support' || i.from !== i.owner;
const report = {
  warnings,
  steps: steps.length,
  missingUses: missing,
  issues,
};
if (args.has('--json')) {
  console.log(JSON.stringify(report, null, 2));
} else if (!args.has('--page')) {
  for (const w of warnings) console.log(`WARN ${w}`);
  const other = missing.filter((m) => m.other);
  console.log(`steps read ${steps.length}; tools reached but not in the feature's tools or uses: ${missing.length} (${other.length} of another module)`);
  for (const m of other) console.log(`USES ${m.file}#${m.key} ${m.tool} (${m.owner})`);
  for (const i of issues.filter((x) => args.has('--all') || cross(x))) console.log(`${i.kind.toUpperCase()} ${i.at} ${i.tool} (${i.owner}): ${i.detail}`);
  console.log(`calls checked: ${checked.inputs} inputs, ${checked.outputs} typed reads, ${checked.errors} expected error codes; issues: ${issues.length}, across modules ${issues.filter(cross).length}`);
}

if (args.has('--page')) {
  const expect = new Map();
  const add = (owner, tool, caller, how) => {
    if (owner === caller) return;
    if (!expect.has(owner)) expect.set(owner, new Map());
    const byTool = expect.get(owner);
    if (!byTool.has(tool)) byTool.set(tool, new Map());
    const byCaller = byTool.get(tool);
    if (!byCaller.has(caller)) byCaller.set(caller, new Set());
    byCaller.get(caller).add(how);
  };
  const featureModule = new Map([...features].map(([id, f]) => [id, f.module]));
  for (const [name, t] of Object.entries(tools)) {
    for (const f of t.features ?? []) {
      const m = featureModule.get(f);
      if (m && index.lists.includes(m)) add(t.module, name, m, 'list');
    }
    for (const c of t.calls ?? []) if (known(c)) add(tools[c].module, c, t.module, `tool ${name}`);
  }
  for (const s of steps) {
    if (!s.module) continue;
    for (const t of s.uses) if (known(t)) add(moduleOf(t), t, s.module, 'bindings');
  }
  for (const sf of sourceFiles.filter((s) => s.fileName.endsWith('.spec.ts'))) {
    const mod = await import(pathToFileURL(sf.fileName).href);
    for (const [key, list] of Object.entries(mod.uses ?? {})) {
      const m = features.get(key.slice(0, key.lastIndexOf('.')))?.module;
      if (m) for (const t of list) if (known(t)) add(moduleOf(t), t, m, 'bindings');
    }
  }
  const lines = [
    '# Cross-module calls',
    '',
    'Printed by `node acceptance/_proof/cross-calls.mjs --page` from `index.json` and the bindings\' `uses` exports.',
    '',
    'For each module, the tools of it that other modules call, and who calls them:',
    '',
    '- **list**: a feature of the calling module\'s list names the tool;',
    '- **tool `x`**: the calling module\'s tool `x` calls it at run time (`calls` in `index.json`);',
    '- **bindings**: the calling module\'s acceptance steps call it to set up or read back (`uses`).',
    '',
    'A builder of a module reads its own section: these are the shapes, in its contract under `acceptance/contracts/<module>.ts`, that other modules rely on. Change one only together with its callers.',
    '',
  ];
  const owners = [...expect.keys()].sort();
  lines.push('## Summary', '', '| Owning module | Tools called by others | Calling modules |', '|---|---|---|');
  for (const owner of owners) {
    const byTool = expect.get(owner);
    const callers = new Set([...byTool.values()].flatMap((m) => [...m.keys()]));
    lines.push(`| ${owner} | ${byTool.size} | ${[...callers].sort().join(', ')} |`);
  }
  lines.push('');
  for (const owner of owners) {
    const byTool = expect.get(owner);
    lines.push(`## ${owner}`, '', `Contract: ${fs.existsSync(path.join(CONTRACTS, `${owner}.ts`)) ? `\`${owner}.ts\`` : 'none yet'}.`, '', '| Tool | Pinned in | Called by |', '|---|---|---|');
    for (const tool of [...byTool.keys()].sort()) {
      const pinned = (contracts.get(tool) ?? []).map((c) => `\`${c.file}\``).join(', ') || '**not pinned**';
      const callers = [...byTool.get(tool)]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([m, how]) => `${m} (${[...how].sort().map((h) => (h.startsWith('tool ') ? `tool \`${h.slice(5)}\`` : h)).join(', ')})`)
        .join('; ');
      lines.push(`| \`${tool}\` | ${pinned} | ${callers} |`);
    }
    lines.push('');
  }
  const reporting = await import(pathToFileURL(path.join(CONTRACTS, 'reporting.ts')).href);
  const ownerOfPrefix = (prefix) => Object.entries(tools).find(([name]) => name.startsWith(`${prefix}.`))?.[1].module ?? `${prefix} (no tool indexed yet)`;
  lines.push(
    '## Metrics other modules register',
    '',
    'Reporting reads these Metric keys (`METRICS` in `reporting.ts`); the module that owns the data registers each one.',
    '',
    '| Metric key | Registered by |',
    '|---|---|',
  );
  for (const key of Object.values(reporting.METRICS)) lines.push(`| \`${key}\` | ${ownerOfPrefix(key.split('.')[0])} |`);
  lines.push('');
  console.log(lines.join('\n'));
}
