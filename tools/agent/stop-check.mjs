#!/usr/bin/env node
// @ts-check
// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: MIT

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git, tryGit } from './lib.mjs';

const TIMEOUT_MS = 840_000;
const MAX_LINES = 20;

/** @returns {Promise<string>} */
async function readStdin() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

/** @type {{ cwd?: string, stop_hook_active?: boolean }} */
let input = {};
try {
  input = JSON.parse((await readStdin()) || '{}');
} catch {
}

const cwd = input.cwd ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const root = tryGit(cwd, ['rev-parse', '--show-toplevel']);
if (!root || !existsSync(path.join(root, 'tools', 'agent', 'check.mjs'))) process.exit(0);

const base = process.env['TURBO_SCM_BASE'] || 'main';
const mergeBase = tryGit(root, ['merge-base', 'HEAD', base]);
const untracked = git(root, ['ls-files', '--others', '--exclude-standard']);
const diff = mergeBase ? git(root, ['diff', mergeBase]) : null;
if (mergeBase && !diff && !untracked) process.exit(0);

/** @returns {Promise<{ code: number | null, output: string, timedOut: boolean }>} */
function runCheck() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(root ?? '', 'tools', 'agent', 'check.mjs'), '--fast'], {
      cwd: root ?? undefined,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ code: null, output, timedOut: true });
    }, TIMEOUT_MS);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output, timedOut: false });
    });
  });
}

const result = await runCheck();
const stateFile = path.join(root, '.check', 'stop-hook.json');
if (result.code === 0) {
  rmSync(stateFile, { force: true });
  process.exit(0);
}

const lines = result.output.split('\n');
const errorLines = result.timedOut ? ['ERROR env check timed out'] : lines.filter((l) => l.startsWith('ERROR '));
if (!errorLines.length) errorLines.push(`ERROR env pnpm check --fast exited with ${result.code} and printed no ERROR line`);
const summary = lines.find((l) => /^(FAIL|PASS) /.test(l)) ?? '';
const logPath = /Details: (\S+)/.exec(summary)?.[1] ?? '.check/logs/';

const fingerprint = createHash('sha256')
  .update(errorLines.join('\n'))
  .update('\0')
  .update(diff ?? '')
  .update('\0')
  .update(untracked)
  .digest('hex');
/** @type {{ fingerprint?: string }} */
let last = {};
try {
  last = JSON.parse(readFileSync(stateFile, 'utf8'));
} catch {
}
if (input.stop_hook_active && last.fingerprint === fingerprint) {
  const message =
    `pnpm check --fast still fails with the same ${errorLines.length} error(s) and no new changes, ` +
    `so this stop is allowed. The work is not done. Details: ${logPath}`;
  console.log(JSON.stringify({ systemMessage: message }));
  process.exit(0);
}
mkdirSync(path.dirname(stateFile), { recursive: true });
writeFileSync(stateFile, JSON.stringify({ fingerprint, at: new Date().toISOString() }, null, 2));

const shown = errorLines.slice(0, MAX_LINES);
const more = errorLines.length > MAX_LINES ? [`... and ${errorLines.length - MAX_LINES} more`] : [];
process.stderr.write(
  [`pnpm check --fast failed, so the work is not done. Fix these, then stop again:`, ...shown, ...more, summary || `Details: ${logPath}`].join('\n') + '\n',
);
process.exit(2);
