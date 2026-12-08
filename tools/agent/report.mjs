// @ts-check
// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: MIT

import path from 'node:path';
import { oneLine, stripAnsi } from './lib.mjs';

const MAX_REASON = 300;

/** @param {string} text */
const clip = (text) => (text.length > MAX_REASON ? `${text.slice(0, MAX_REASON - 3)}...` : text);

/** @param {string} log */
export function parseTsc(log) {
  /** @type {string[]} */
  const out = [];
  for (const line of stripAnsi(log).split('\n')) {
    const m = /^(.+?)\((\d+),\d+\): error TS\d+: (.*)$/.exec(line.trim());
    if (m) out.push(`${m[1]}:${m[2]} ${clip(oneLine(m[3] ?? ''))}`);
  }
  return out;
}

/** @param {string} log */
export function parseLint(log) {
  /** @type {string[]} */
  const out = [];
  for (const line of stripAnsi(log).split('\n')) {
    const m = /^LINT (.+)$/.exec(line.trim());
    if (m?.[1]) out.push(clip(m[1]));
  }
  return out;
}

const ACCEPTANCE_TIMING = /^ERROR e2e test test\/acceptance\/part-\d+\.test\.ts acceptance part \d+ of \d+ [a-z0-9.-]+: \w*Error: TIMING /;

const MARKED_TIMING = /^ERROR e2e test \S+\.test\.ts(?::\d+)? .*: \w*Error: TIMING /;

/** @param {string} line */
export const isTimingMiss = (line) => {
  if (!ACCEPTANCE_TIMING.test(line) && !MARKED_TIMING.test(line)) return false;
  const detail = /^ERROR \S+ test \S+ (.*)$/.exec(line)?.[1] ?? '';
  return !suiteFailureName(detail);
};

/** @param {string} line */
export const asTimingLine = (line) => line.replace(/^ERROR /, 'TIMING ');

/** @param {string} line */
export const timingAsError = (line) => line.replace(/^TIMING /, 'ERROR ');

/**
 * @param {string} log
 * @param {ReturnType<typeof unhandledErrors>} [recorded]
 */
export const caughtUnhandled = (log, recorded) => recorded ? recorded.length > 0 : /^Vitest caught \d+ unhandled errors? during the test run/m.test(stripAnsi(log));

/**
 * @typedef {object} TestSummary
 * @property {number} files
 * @property {number} tests
 * @property {{ file: string, detail: string }[]} failures
 */

const WORKER_EXIT = /Worker exited unexpectedly|Worker (?:forks|threads) emitted error/;
const STAND_IN = /^Error: STACK_TRACE_ERROR\s*$/;

/**
 * @param {string} log
 * @param {string} rel
 * @param {string[]} names
 * @param {string} at
 */
function timedOut(log, rel, names, at) {
  const file = `FAIL  ${rel}`;
  const tail = ` > ${names.join(' > ')}`;
  const lines = stripAnsi(log).split('\n');
  for (const [i, line] of lines.entries()) {
    const text = line.trimEnd();
    if (!text.endsWith(tail)) continue;
    const start = text.lastIndexOf(file, text.length - tail.length);
    const between = start === -1 ? undefined : text.slice(start + file.length, text.length - tail.length);
    if (between !== '' && between !== at) continue;
    let after = i + 1;
    while (/^FAIL {2}/.test((lines[after] ?? '').trim())) after++;
    const next = (lines[after] ?? '').trim();
    if (/timed out in \d+ms/.test(next)) return next;
  }
  return 'Error: timed out (vitest kept no message; see the test log)';
}

export const UNHANDLED_NAMES = /** @type {const} */ (['an unhandled rejection', 'an uncaught exception', 'an unhandled error']);

/** @param {string} name */
export const suiteFailureName = (name) => /^(suite "(?:[^"\\]|\\.)*" failed)(?:: |$)/.exec(name)?.[1];

/** @param {string} name */
export const wholeFileFailure = (name) => name === 'the file failed to run' || suiteFailureName(name) === name || /** @type {readonly string[]} */ (UNHANDLED_NAMES).includes(name);

const ORIGINATED = /^This error originated in "(.+?)" test file\./;

const VITEST_STDOUT = /^(?:↓ |[✓×↓❯] \S+ \(\d+ tests?[ |)]|[✓×↓] .* \d+(?:\.\d+)?m?s$|(?:Test Files|Tests|Errors|Start at|Duration) {2}|JSON report written to |RUN {2}v\d)/;

const TEST_CONSOLE = /^(?:stdout|stderr) \| /;

/** @param {string} log */
function loggedSuiteFailures(log) {
  /** @type {Map<string, { name: string, message: string }[]>} */
  const failures = new Map();
  if (!log.includes('Failed Suite')) return failures;
  /** @type {{ file: string, name: string }[]} */
  const headings = [];
  let reading = false;
  for (const line of stripAnsi(log).split('\n')) {
    const text = line.trim();
    if (!text || TEST_CONSOLE.test(text) || VITEST_STDOUT.test(text)) continue;
    if (/^⎯+\[\d+\/\d+\]⎯*$/.test(text)) continue;
    if (text.startsWith('⎯')) {
      reading = /^⎯+ Failed Suites? \d+ ⎯+$/.test(text);
      headings.length = 0;
      continue;
    }
    if (!reading) continue;
    const heading = /^FAIL {2}(.+?)(?::\d+:\d+)?(?: > (.*))?$/.exec(text);
    if (heading?.[1]) {
      headings.push({ file: heading[1], name: heading[2] ?? '' });
    } else if (headings.length) {
      for (const { file, name } of headings) {
        const existing = failures.get(file) ?? [];
        existing.push({ name, message: text });
        failures.set(file, existing);
      }
      headings.length = 0;
    }
  }
  return failures;
}

/**
 * @param {string[]} lines
 * @param {number} from
 */
function goesOn(lines, from) {
  for (let i = from; i < lines.length; i++) {
    const text = (lines[i] ?? '').trim();
    if (/^⎯+(?: .+? ⎯+)?$/.test(text)) return false;
    if (text.startsWith('Serialized Error:') || ORIGINATED.test(text)) return true;
  }
  return false;
}

/**
 * @param {string} log
 * @returns {{ name: typeof UNHANDLED_NAMES[number], message: string, at: string, file: string }[]}
 */
export function unhandledErrors(log) {
  /** @type {{ name: typeof UNHANDLED_NAMES[number], message: string, at: string, file: string }[]} */
  const found = [];
  let inSection = false;
  /** @type {typeof found[number] | undefined} */
  let error;
  let printedWhole = false;
  let ownRead = false;
  const lines = stripAnsi(log).split('\n').filter((line) => !TEST_CONSOLE.test(line.trimStart()));
  for (const [i, line] of lines.entries()) {
    const text = line.trim();
    const banner = /^⎯+ (.+?) ⎯+$/.exec(text)?.[1];
    if (banner === 'Unhandled Errors') {
      inSection = true;
      continue;
    }
    if (!inSection) continue;
    if (banner !== undefined) {
      const name = banner === 'Unhandled Rejection' ? 'an unhandled rejection' : banner === 'Uncaught Exception' ? 'an uncaught exception' : 'an unhandled error';
      error = { name, message: '', at: '', file: '' };
      found.push(error);
      printedWhole = false;
      ownRead = false;
      continue;
    }
    if (/^⎯+$/.test(text)) {
      if (goesOn(lines, i + 1)) continue;
      inSection = false;
      error = undefined;
      continue;
    }
    if (!error) continue;
    const file = ORIGINATED.exec(text)?.[1];
    const own = /^Serialized Error: (.+)$/.exec(text)?.[1];
    if (file) error.file = file;
    else if (own !== undefined) {
      if (printedWhole && !ownRead) error.message = own;
      ownRead = true;
    } else if (!error.message && text && !VITEST_STDOUT.test(text)) {
      printedWhole = /^[{[]/.test(text);
      error.message = text === '{' || text === '[' ? '{}' : text;
    } else if (!error.at) {
      const frame = /^❯ (?:.* )?(\S+):(\d+):\d+$/.exec(text);
      if (frame) error.at = `${frame[1]}:${frame[2]}`;
    }
  }
  return found;
}

/**
 * @param {string} log
 * @param {ReturnType<typeof unhandledErrors>} [recorded]
 */
export function caughtSaid(log, recorded) {
  const caught = recorded ?? unhandledErrors(log);
  const first = caught[0];
  if (!first) return '';
  const where = first.file ? ` in ${first.file}` : ' vitest tied to no test file';
  return clip(`${first.name}${where}: ${oneLine(first.message || 'no message')}${first.at ? ` (at ${first.at})` : ''}${caught.length > 1 ? `, and ${caught.length - 1} more` : ''}`);
}

/**
 * @param {any} report
 * @param {string} packageDir
 * @param {string} [log]
 * @returns {TestSummary}
 */
export function readVitestReport(report, packageDir, log = '') {
  /** @type {TestSummary} */
  const summary = { files: 0, tests: 0, failures: [] };
  const historical = loggedSuiteFailures(log);
  for (const file of report?.testResults ?? []) {
    summary.files++;
    const rel = path.relative(packageDir, String(file.name)).split(path.sep).join('/');
    const assertions = Array.isArray(file.assertionResults) ? file.assertionResults : [];
    summary.tests += assertions.filter((/** @type {any} */ a) => a.status === 'passed' || a.status === 'failed').length;
    const failed = assertions.filter((/** @type {any} */ a) => a.status === 'failed');
    for (const a of failed) {
      const where = a.location?.line ? `${rel}:${a.location.line}` : rel;
      const said = stripAnsi(String(a.failureMessages?.[0] ?? 'failed')).split('\n')[0] ?? 'failed';
      const names = [...(Array.isArray(a.ancestorTitles) ? a.ancestorTitles.map(String) : []), String(a.title ?? '')];
      const at = a.location?.line && a.location?.column ? `:${a.location.line}:${a.location.column}` : '';
      const first = STAND_IN.test(said) ? timedOut(log, rel, names, at) : said;
      summary.failures.push({ file: rel, detail: clip(`${where} ${oneLine(String(a.fullName))}: ${oneLine(first)}`) });
    }
    const suites = Array.isArray(file.suiteFailures) ? file.suiteFailures : historical.get(rel) ?? [];
    for (const suite of suites) {
      const where = `${rel} suite ${JSON.stringify(suite.name || rel)} failed`;
      const first = stripAnsi(String(suite.message)).split('\n')[0] ?? '';
      summary.failures.push({ file: rel, detail: clip(`${where}: ${oneLine(first)}`) });
    }
    if (file.status === 'failed' && !suites.length && failed.length === 0) {
      const first = stripAnsi(String(file.message || 'the file failed to run')).split('\n').find((l) => l.trim()) ?? '';
      summary.failures.push({ file: rel, detail: clip(`${rel} ${oneLine(first)}`) });
    }
    const unrun = assertions.filter((/** @type {any} */ a) => a.status === 'pending' && a.duration === undefined);
    const last = assertions.at(-1);
    if (WORKER_EXIT.test(log) && file.status !== 'failed' && last?.status === 'pending' && last.duration === undefined) {
      summary.failures.push({ file: rel, detail: clip(`${rel} its test worker exited unexpectedly (killed, crashed or out of memory), so ${unrun.length} of its tests did not run`) });
    }
  }
  if (WORKER_EXIT.test(log) && !summary.failures.some((f) => f.detail.includes('its test worker exited unexpectedly'))) {
    summary.failures.push({ file: '', detail: 'a test worker exited unexpectedly (killed, crashed or out of memory), so a test file did not finish; see the test log' });
  }
  const only = summary.files === 1 ? path.relative(packageDir, String(report.testResults[0]?.name)).split(path.sep).join('/') : '';
  /** @type {ReturnType<typeof unhandledErrors>} */
  const outside = Array.isArray(report?.unhandledErrors) ? report.unhandledErrors : unhandledErrors(log);
  const caught = outside.map((e) => (e.file ? e : { ...e, file: only }));
  /** @type {Set<string>} */
  const named = new Set();
  for (const error of caught) {
    if (!error.file || named.has(error.file)) continue;
    named.add(error.file);
    const more = caught.filter((e) => e.file === error.file).length - 1;
    summary.failures.push({ file: error.file, detail: clip(`${error.file} ${error.name}: ${oneLine(error.message || 'no message')}${error.at ? ` (at ${error.at})` : ''}${more > 0 ? `, and ${more} more` : ''}`) });
  }
  return summary;
}
