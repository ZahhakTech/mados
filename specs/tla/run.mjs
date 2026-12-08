#!/usr/bin/env node
// @ts-check
// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, '.out');
const USAGE = 'Usage: pnpm tla [--big] [--only <name>] [--workers <n>] [--heap <size>] | pnpm tla trace <file.ndjson>...';

/** @type {string[]} */
const errors = [];
let passed = 0;

/**
 * @param {string} message
 * @returns {never}
 */
function envError(message) {
  console.log(`ERROR env ${message}`);
  console.log('FAIL environment problem');
  process.exit(3);
}

const argv = process.argv.slice(2);
const traceMode = argv[0] === 'trace';
/** @type {string[]} */
const traceFiles = [];
let big = false;
/** @type {string | null} */
let only = null;
let workers = Math.max(1, Math.min(4, os.availableParallelism()));
/** @type {string | null} */
let heap = null;
for (let i = traceMode ? 1 : 0; i < argv.length; i++) {
  const arg = argv[i] ?? '';
  const value = () => {
    const v = argv[++i];
    if (v === undefined) envError(`${arg} needs a value. ${USAGE}`);
    return v;
  };
  if (arg === '--big') big = true;
  else if (arg === '--only') only = value();
  else if (arg === '--workers') workers = Number(value());
  else if (arg === '--heap') heap = value();
  else if (traceMode && !arg.startsWith('--')) traceFiles.push(path.resolve(arg));
  else envError(`unknown option ${arg}. ${USAGE}`);
}
if (!Number.isInteger(workers) || workers < 1) envError(`--workers must be a positive integer. ${USAGE}`);
if (traceMode && traceFiles.length === 0) envError(`trace needs at least one file. ${USAGE}`);
heap ??= big ? `${Math.floor((os.totalmem() * 0.75) / 2 ** 20)}m` : '2g';

/** @type {{ tla2tools: { version: string, url: string, sha256: string, bytes: number } }} */
const tools = JSON.parse(readFileSync(path.join(HERE, 'tools.json'), 'utf8'));
const pin = tools.tla2tools;
const jar = path.join(HERE, '.tools', `tla2tools-${pin.version}.jar`);

/** @param {Buffer} bytes */
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function ensureJar() {
  if (existsSync(jar)) {
    const got = sha256(readFileSync(jar));
    if (got === pin.sha256) return;
    envError(`${path.relative(process.cwd(), jar)} has sha256 ${got}, not the pinned ${pin.sha256}. Delete it to fetch it again`);
  }
  let bytes;
  try {
    const response = await fetch(pin.url, { redirect: 'follow' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    bytes = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    envError(`cannot fetch ${pin.url}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const got = sha256(bytes);
  if (got !== pin.sha256 || bytes.length !== pin.bytes) {
    envError(`${pin.url} has sha256 ${got} and ${bytes.length} bytes, not the pinned ${pin.sha256} and ${pin.bytes}`);
  }
  mkdirSync(path.dirname(jar), { recursive: true });
  const partial = `${jar}.${process.pid}.part`;
  writeFileSync(partial, bytes);
  renameSync(partial, jar);
}

function ensureJava() {
  const java = spawnSync('java', ['-version'], { encoding: 'utf8' });
  if (java.error || java.status !== 0) envError('java is not on PATH. Install Java 11 or later (TLC needs it)');
}

/**
 * @typedef {object} TlcResult
 * @property {'pass' | 'invariant' | 'temporal' | 'deadlock' | 'error'} outcome
 * @property {string | null} invariant
 * @property {number | null} states
 * @property {number | null} depth
 * @property {number} seconds
 * @property {string} output
 * @property {string} log
 */

/**
 * @param {{ dir: string, spec: string, config: string, logName: string, workers: number, library?: string, extra?: string[] }} run
 * @returns {TlcResult}
 */
function tlc(run) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'tlc-'));
  const args = [
    `-Djava.io.tmpdir=${tmp}`,
    ...(run.library ? [`-DTLA-Library=${run.library}`] : []),
    '-XX:+UseParallelGC',
    `-Xmx${heap}`,
    '-cp',
    jar,
    'tlc2.TLC',
    '-config',
    run.config,
    '-workers',
    String(run.workers),
    '-metadir',
    path.join(tmp, 'states'),
    ...(run.extra ?? []),
    run.spec,
  ];
  mkdirSync(OUT, { recursive: true });
  const logFile = path.join(OUT, `${run.logName.replace(/[^A-Za-z0-9._-]+/g, '-')}.log`);
  const fd = openSync(logFile, 'w');
  const started = Date.now();
  spawnSync('java', args, { cwd: run.dir, stdio: ['ignore', fd, fd] });
  closeSync(fd);
  const seconds = Math.round((Date.now() - started) / 1000);
  rmSync(tmp, { recursive: true, force: true });
  const output = readFileSync(logFile, 'utf8');

  const count = (/** @type {RegExp} */ re) => {
    const m = [...output.matchAll(re)].at(-1);
    return m?.[1] ? Number(m[1].replaceAll(',', '')) : null;
  };
  const states = count(/([\d,]+) distinct states? found/g);
  const depth = count(/The depth of the complete state graph search is (\d+)/g);
  const invariant = /Error: Invariant (\w+) is violated/.exec(output)?.[1] ?? null;
  /** @type {TlcResult['outcome']} */
  let outcome = 'error';
  if (invariant) outcome = 'invariant';
  else if (output.includes('Error: Temporal properties were violated')) outcome = 'temporal';
  else if (output.includes('Error: Deadlock reached')) outcome = 'deadlock';
  else if (output.includes('Model checking completed. No error has been found.')) outcome = 'pass';
  return { outcome, invariant, states, depth, seconds, output, log: path.relative(process.cwd(), logFile) };
}

/** @param {number | null} n */
const fmt = (n) => (n === null ? '?' : n.toLocaleString('en-GB'));

const CONFIG_KEYWORD = /^(SPECIFICATION|INIT|NEXT|CONSTANTS?|INVARIANTS?|PROPERTY|PROPERTIES|CONSTRAINTS?|ACTION_CONSTRAINTS?|SYMMETRY|VIEW|ALIAS|CHECK_DEADLOCK|POSTCONDITION)\b\s*(.*)$/;

/** @param {string} text */
function configProperties(text) {
  /** @type {string[]} */
  const names = [];
  let inProperties = false;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\\\*.*$/, '').trim();
    if (!line) continue;
    const keyword = CONFIG_KEYWORD.exec(line);
    if (keyword) inProperties = keyword[1] === 'PROPERTY' || keyword[1] === 'PROPERTIES';
    const rest = keyword ? (keyword[2] ?? '') : line;
    if (inProperties) names.push(...rest.split(/\s+/).filter(Boolean));
  }
  return names;
}

/**
 * @param {string} modelDir
 * @param {string} spec
 * @param {{ name: string, config: string, expect: 'pass' | { violates: string } }} check
 */
function runCheck(modelDir, spec, check) {
  const model = path.basename(modelDir);
  const label = `${model}/${check.name.replaceAll(' ', '-')}`;
  const variant = check.expect !== 'pass';
  const r = tlc({ dir: modelDir, spec, config: check.config, logName: label, workers: variant ? 1 : workers });
  const stats = `${fmt(r.states)} distinct states, depth ${r.depth ?? '?'}, ${r.seconds}s`;
  if (check.expect === 'pass') {
    if (r.outcome === 'pass') {
      passed++;
      console.log(`PASS ${label}: ${stats}`);
    } else {
      const what = r.outcome === 'invariant' ? `invariant ${r.invariant} is violated` : r.outcome === 'temporal' ? 'a temporal property is violated' : r.outcome;
      errors.push(`ERROR tla ${label} ${what}. See ${r.log}`);
    }
    return;
  }
  const want = check.expect.violates;
  const temporal = configProperties(readFileSync(path.join(modelDir, check.config), 'utf8'));
  const caught = r.outcome === 'invariant' ? r.invariant === want : r.outcome === 'temporal' && temporal.length === 1 && temporal[0] === want;
  if (caught) {
    passed++;
    console.log(`PASS ${label}: violates ${want} as expected (counterexample in ${r.log}; ${stats})`);
  } else {
    const got = r.outcome === 'pass' ? 'TLC found no error' : r.outcome === 'invariant' ? `TLC found ${r.invariant} violated instead` : `TLC ended with ${r.outcome}`;
    errors.push(`ERROR tla ${label} must violate ${want}, but ${got}. See ${r.log}`);
  }
}

/**
 * @param {unknown} value
 * @param {string} [key]
 * @returns {string}
 */
function toTla(value, key = '') {
  if (Array.isArray(value)) {
    const items = value.map((v) => toTla(v));
    return key === 'xip' ? `{${items.join(', ')}}` : `<<${items.join(', ')}>>`;
  }
  if (value === null || value === undefined) throw new Error('a trace holds no nulls');
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`not a natural number: ${value}`);
    return String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  const fields = Object.entries(/** @type {Record<string, unknown>} */ (value)).map(([k, v]) => `${k} |-> ${toTla(v, k)}`);
  return `[${fields.join(', ')}]`;
}

/**
 * @param {string} modelDir
 * @param {string} file
 */
function runTrace(modelDir, file) {
  const model = path.basename(modelDir);
  const label = `${model}/trace/${path.basename(file, '.ndjson')}`;
  const lines = readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '');
  /** @type {{ batchSize: number, writes: number[], commit?: string }} */
  const header = JSON.parse(lines[0] ?? '{}');
  /** @type {Record<string, unknown>[]} */
  const steps = lines.slice(1).map((line) => JSON.parse(line));
  if (!Number.isInteger(header.batchSize) || !Array.isArray(header.writes) || steps.length === 0) {
    errors.push(`ERROR tla ${label} is not a recorded trace: the first line must hold batchSize and writes, then one line per step`);
    return;
  }
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tla-trace-'));
  const name = 'RecordedTrace';
  writeFileSync(
    path.join(dir, `${name}.tla`),
    [
      `---- MODULE ${name} ----`,
      'EXTENDS OutboxTrace',
      `TraceWrites == ${toTla(header.writes)}`,
      'TraceLog == <<',
      steps.map((s) => `  ${toTla(s)}`).join(',\n'),
      '>>',
      '====',
      '',
    ].join('\n'),
  );
  writeFileSync(
    path.join(dir, `${name}.cfg`),
    [
      'SPECIFICATION TraceSpec',
      'CONSTANTS',
      '  Writes <- TraceWrites',
      '  Log <- TraceLog',
      `  BatchSize = ${header.batchSize}`,
      '  MaxFaults = 1000000',
      '  MaxPromotions = 0',
      '  Variant = "none"',
      'INVARIANTS CanContinue NotDone',
      '',
    ].join('\n'),
  );
  const r = tlc({
    dir,
    spec: `${name}.tla`,
    config: `${name}.cfg`,
    logName: label,
    workers: 1,
    library: modelDir,
    extra: ['-simulate', 'num=1', '-depth', String(steps.length + 2)],
  });
  rmSync(dir, { recursive: true, force: true });
  if (r.outcome === 'invariant' && r.invariant === 'NotDone') {
    passed++;
    console.log(`PASS ${label}: all ${steps.length} steps are steps of the model (${r.seconds}s)`);
    return;
  }
  if (r.outcome === 'invariant' && r.invariant === 'CanContinue') {
    const reached = [...r.output.matchAll(/\/\\ l = (\d+)/g)].map((m) => Number(m[1]));
    const at = reached.at(-1) ?? 0;
    errors.push(`ERROR tla ${label} step ${at} is not a step of the model: ${JSON.stringify(steps[at - 1] ?? null)}. See ${r.log}`);
    return;
  }
  errors.push(`ERROR tla ${label} TLC ended with ${r.outcome}. See ${r.log}`);
}

ensureJava();
await ensureJar();

const models = readdirSync(HERE, { withFileTypes: true })
  .filter((e) => e.isDirectory() && existsSync(path.join(HERE, e.name, 'checks.json')))
  .map((e) => path.join(HERE, e.name));

for (const modelDir of models) {
  /** @type {{ spec: string, traces?: string, default: any[], big: any[] }} */
  const checks = JSON.parse(readFileSync(path.join(modelDir, 'checks.json'), 'utf8'));
  if (traceMode) {
    if (path.basename(modelDir) !== 'outbox') continue;
    for (const file of traceFiles) runTrace(modelDir, file);
    continue;
  }
  for (const check of big ? checks.big : checks.default) {
    if (only && !check.name.includes(only)) continue;
    runCheck(modelDir, checks.spec, check);
  }
  if (!big && checks.traces && existsSync(path.join(modelDir, checks.traces))) {
    const dir = path.join(modelDir, checks.traces);
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ndjson')).sort()) {
      if (only && !`trace ${file}`.includes(only)) continue;
      runTrace(modelDir, path.join(dir, file));
    }
  }
}

if (errors.length + passed === 0) envError(`no check matched${only ? ` --only ${only}` : ''}`);
for (const e of errors) console.log(e);
console.log(errors.length ? `FAIL ${errors.length} of ${errors.length + passed} TLA+ checks failed` : `PASS ${passed} TLA+ checks`);
process.exit(errors.length ? 1 : 0);
