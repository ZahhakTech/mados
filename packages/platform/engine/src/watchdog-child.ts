// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { writeSync } from 'node:fs';
import { wallNow } from './wall.ts';

const limitMs = Number(process.argv[2]);
const tickMs = Number(process.argv[3]);
const name = process.argv[4] ?? '';
const runner = process.ppid;

if (!Number.isFinite(limitMs) || limitMs <= 0 || !Number.isFinite(tickMs) || tickMs <= 0 || typeof process.send !== 'function') {
  process.exit(2);
}

const monotonic = (): number => Number(process.hrtime.bigint()) / 1e6;

let beatMonotonic = monotonic();
let beatWall = wallNow();

process.on('message', (message: unknown) => {
  if (!Array.isArray(message)) return;
  const [sentMonotonic, sentWall] = message as unknown[];
  if (typeof sentMonotonic === 'number' && sentMonotonic > beatMonotonic) beatMonotonic = sentMonotonic;
  if (typeof sentWall === 'number' && sentWall > beatWall) beatWall = sentWall;
});
process.on('disconnect', () => process.exit(0));
process.stdin.on('data', () => undefined);
process.stdin.on('error', () => undefined);

function judge(): void {
  const silentMs = Math.max(monotonic() - beatMonotonic, wallNow() - beatWall);
  if (silentMs <= limitMs) return;
  if (process.ppid !== runner) process.exit(0);
  const line = JSON.stringify({ t: new Date(wallNow()).toISOString(), worker: name, ev: 'watchdog_kill', silentMs: Math.round(silentMs), limitMs });
  try {
    writeSync(2, `${line}\n`);
  } catch {
  }
  try {
    process.kill(runner, 'SIGKILL');
  } finally {
    process.exit(0);
  }
}

let lastTick = monotonic();
setInterval(() => {
  const now = monotonic();
  const late = now - lastTick;
  lastTick = now;
  if (late > tickMs * 2) setImmediate(judge);
  else judge();
}, tickMs);

process.send('ready');
