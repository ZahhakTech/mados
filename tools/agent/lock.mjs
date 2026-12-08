// @ts-check
// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: MIT

import { closeSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

/** @param {number} pid */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'EPERM';
  }
}

/** @param {string} file */
function ownerOf(file) {
  try {
    const pid = Number(JSON.parse(readFileSync(file, 'utf8')).pid);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} file
 * @param {{ isAlive?: (pid: number) => boolean, pid?: number }} [options]
 * @returns {Promise<{ release: () => void } | { holder: number }>}
 */
export async function tryLock(file, options = {}) {
  const pid = options.pid ?? process.pid;
  const isAlive = options.isAlive ?? alive;
  for (;;) {
    try {
      const fd = openSync(file, 'wx');
      writeSync(fd, `${JSON.stringify({ pid, startedAt: new Date().toISOString() })}\n`);
      closeSync(fd);
      let held = true;
      return {
        release: () => {
          if (held && ownerOf(file) === pid) rmSync(file, { force: true });
          held = false;
        },
      };
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EEXIST') throw err;
    }
    const owner = ownerOf(file);
    if (owner !== null && isAlive(owner)) return { holder: owner };
    if (owner === null) await sleep(50);
    if (ownerOf(file) === owner) rmSync(file, { force: true });
  }
}

/**
 * @param {string} file
 * @param {{ onWait?: (pid: number) => void, pollMs?: number, isAlive?: (pid: number) => boolean, pid?: number }} [options]
 * @returns {Promise<() => void>}
 */
export async function acquireLock(file, options = {}) {
  let told = false;
  for (;;) {
    const got = await tryLock(file, options);
    if ('release' in got) return got.release;
    if (!told) {
      told = true;
      options.onWait?.(got.holder);
    }
    await sleep(options.pollMs ?? 1000);
  }
}
