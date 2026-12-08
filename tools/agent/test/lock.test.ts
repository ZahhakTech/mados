// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: MIT

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { acquireLock } from '../lock.mjs';

const pidIn = (file: string): unknown => (JSON.parse(readFileSync(file, 'utf8')) as { pid: unknown }).pid;
const lockFile = () => path.join(mkdtempSync(path.join(tmpdir(), 'lock-')), 'check.lock');

describe('the check lock', () => {
  it('makes a second check wait, once told, until the first releases', async () => {
    const file = lockFile();
    const first = await acquireLock(file, { pid: 101, isAlive: () => true });
    const waits: number[] = [];
    let secondHolds = false;
    const second = acquireLock(file, { pid: 102, isAlive: () => true, pollMs: 5, onWait: (pid) => waits.push(pid) }).then((release) => {
      secondHolds = true;
      return release;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(secondHolds).toBe(false);
    expect(waits).toEqual([101]);
    first();
    const release = await second;
    expect(secondHolds).toBe(true);
    expect(pidIn(file)).toBe(102);
    release();
    expect(existsSync(file)).toBe(false);
  });

  it('takes over a lock left by a check that was killed', async () => {
    const file = lockFile();
    writeFileSync(file, JSON.stringify({ pid: 999_999 }));
    const waits: number[] = [];
    const release = await acquireLock(file, { pid: 103, isAlive: (pid) => pid !== 999_999, onWait: (pid) => waits.push(pid) });
    expect(waits).toEqual([]);
    expect(pidIn(file)).toBe(103);
    release();
  });

  it('never removes a lock another check took over', async () => {
    const file = lockFile();
    const release = await acquireLock(file, { pid: 104 });
    writeFileSync(file, JSON.stringify({ pid: 105 }));
    release();
    expect(pidIn(file)).toBe(105);
  });
});
