// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { fork, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { wallNow } from './wall.ts';

export const WATCHDOG_TICK_MS = 250;
const BEAT_MS = 500;
const RESPAWN_MS = 1_000;

export interface Watchdog {
  readonly armed: boolean;
  live(): boolean;
  readonly ready: Promise<void>;
  stop(): void;
}

export interface WatchdogOptions {
  limitMs: number;
  name: string;
  log: (entry: Record<string, unknown>) => void;
}

const CHILD = fileURLToPath(new URL('./watchdog-child.ts', import.meta.url));

const monotonic = (): number => Number(process.hrtime.bigint()) / 1e6;

const PROC = existsSync('/proc/self/stat');

function runningOnLinux(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'latin1');
    const state = stat.charAt(stat.lastIndexOf(')') + 2);
    return state !== 'Z' && state !== 'X' && state !== 'x';
  } catch {
    return false;
  }
}

export function startWatchdog(options: WatchdogOptions): Watchdog {
  const { limitMs, name, log } = options;
  if (!(limitMs > BEAT_MS * 2)) throw new Error(`the stall limit must be more than ${BEAT_MS * 2} ms`);
  let armed = false;
  let stopped = false;
  let child: ChildProcess | null = null;
  let markReady: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });

  const spawn = (): void => {
    if (stopped) return;
    const next = fork(CHILD, [String(limitMs), String(WATCHDOG_TICK_MS), name], {
      stdio: ['pipe', 'inherit', 'inherit', 'ipc'],
      execArgv: [],
      serialization: 'json',
    });
    child = next;
    next.stdin?.on('error', () => undefined);
    next.on('message', (message) => {
      if (message !== 'ready' || child !== next) return;
      armed = true;
      next.unref();
      next.channel?.unref();
      (next.stdin as (NodeJS.WritableStream & { unref?: () => void }) | null)?.unref?.();
      markReady();
    });
    let gone = false;
    const lost = (reason: string): void => {
      if (gone) return;
      gone = true;
      if (child !== next) return;
      armed = false;
      child = null;
      if (stopped) return;
      log({ ev: 'watchdog_lost', worker: name, reason });
      setTimeout(spawn, RESPAWN_MS).unref();
    };
    next.on('error', (error) => lost(error.message));
    next.on('exit', (code, signal) => lost(`exit ${String(code ?? signal)}`));
  };

  const beat = setInterval(() => {
    const current = child;
    if (!current?.connected) return;
    try {
      current.send([monotonic(), wallNow()], () => undefined);
    } catch {
    }
  }, BEAT_MS);
  beat.unref();
  spawn();

  const PROBE = Buffer.of(0);
  const live = (): boolean => {
    const current = child;
    if (!armed || !current) return false;
    const fd = (current.stdin as { _handle?: { fd?: unknown } } | null)?._handle?.fd;
    try {
      if (typeof fd === 'number' && fd >= 0) {
        writeSync(fd, PROBE);
      } else {
        if (current.pid === undefined) return false;
        process.kill(current.pid, 0);
      }
      if (PROC && current.pid !== undefined && !runningOnLinux(current.pid)) {
        armed = false;
        return false;
      }
      return true;
    } catch (error) {
      if ((error as { code?: unknown }).code === 'EAGAIN') return true;
      armed = false;
      return false;
    }
  };

  return {
    get armed() {
      return armed;
    },
    live,
    ready,
    stop() {
      if (stopped) return;
      stopped = true;
      armed = false;
      clearInterval(beat);
      const current = child;
      child = null;
      if (current?.connected) current.disconnect();
    },
  };
}
