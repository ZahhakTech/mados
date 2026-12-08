// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { startWatchdog, WATCHDOG_TICK_MS, type Watchdog } from './watchdog.ts';
import type { SendOptions, SendResult } from './send.ts';
import { wallNow } from './wall.ts';

export const SAFETY_MS = 5_000;

export const DEFAULT_SEND_TIMEOUT_MS = 15_000;

export interface SendBoundOptions {
  workerId: string;
  sends: boolean;
  leaseSeconds?: number;
  sendTimeoutMs?: number;
  stallLimitMs?: number;
  lookupLagSeconds?: number;
  quarantineSeconds?: number;
  log: (entry: Record<string, unknown>) => void;
}

export interface SendWindow {
  roomMs: number;
  monotonic: number;
  wall: number;
  leaseEnd: number;
}

export type BoundOutcome =
  | { kind: 'withheld' }
  | { kind: 'timed_out' }
  | { kind: 'returned'; result: SendResult; asked: boolean; saidYes: boolean; held: boolean };

export interface SendBound {
  readonly leaseSeconds: number;
  readonly sendTimeoutMs: number;
  readonly stallLimitMs: number;
  readonly quarantineSeconds: number;
  arm(): Promise<void>;
  stop(): void;
  window(claimedAt: number, claimedWall: number, leaseMs: number): SendWindow;
  allowed(window: SendWindow, timeoutMs?: number): boolean;
  send(window: SendWindow, ref: string, call: (options: SendOptions) => Promise<SendResult>, timeoutMs?: number, onLate?: (late: SendResult) => void): Promise<BoundOutcome>;
  quarantineEnd(startedAt: number, senderSeconds: number | null): number;
}

export function createSendBound(options: SendBoundOptions): SendBound {
  const { log, workerId } = options;
  const leaseSeconds = options.leaseSeconds ?? 30;
  const sendTimeoutMs = options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
  const stallLimitMs = options.stallLimitMs ?? 10_000;
  const lookupLagSeconds = options.lookupLagSeconds ?? 15;
  if (!(stallLimitMs > 0 && stallLimitMs < leaseSeconds * 1000)) throw new Error('stallLimitMs must be under the lease');
  const minQuarantineSeconds = leaseSeconds + (stallLimitMs + WATCHDOG_TICK_MS) / 1000 + lookupLagSeconds;
  const quarantineSeconds = options.quarantineSeconds ?? Math.ceil(minQuarantineSeconds);
  if (!(quarantineSeconds >= minQuarantineSeconds)) {
    throw new Error(`quarantineSeconds must be at least the lease, the stall bound and the lookup lag: ${minQuarantineSeconds} s`);
  }

  let watchdog: Watchdog | null = null;

  const allowed = (window: SendWindow, timeoutMs: number = sendTimeoutMs): boolean => {
    const sooner = timeoutMs - sendTimeoutMs;
    return performance.now() <= window.monotonic - sooner && wallNow() <= window.wall - sooner && watchdog?.live() === true;
  };

  return {
    leaseSeconds,
    sendTimeoutMs,
    stallLimitMs,
    quarantineSeconds,
    async arm() {
      if (!options.sends) return;
      watchdog ??= startWatchdog({ limitMs: stallLimitMs, name: workerId, log });
      if (watchdog.armed) return;
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('the stall watchdog did not start')), 10_000);
      });
      try {
        await Promise.race([watchdog.ready, late]);
      } finally {
        clearTimeout(timer);
      }
    },
    stop() {
      watchdog?.stop();
      watchdog = null;
    },
    window(claimedAt, claimedWall, leaseMs) {
      const roomMs = leaseMs - SAFETY_MS - sendTimeoutMs;
      return { roomMs, monotonic: claimedAt + roomMs, wall: claimedWall + roomMs, leaseEnd: claimedAt + leaseMs };
    },
    allowed,
    async send(window, ref, call, timeoutMs = sendTimeoutMs, onLate) {
      let asked = false;
      let saidYes = false;
      let held = false;
      const mayWrite = (): boolean => {
        asked = true;
        if (allowed(window, timeoutMs)) {
          saidYes = true;
          return true;
        }
        held = true;
        return false;
      };
      if (!allowed(window, timeoutMs)) return { kind: 'withheld' };
      let returned = false;
      const pending = Promise.resolve()
        .then(() => call({ timeoutMs, mayWrite }))
        .catch((): SendResult => ({ status: 'uncertain' }))
        .then((r) => {
          returned = true;
          return r;
        });
      let timer: NodeJS.Timeout | undefined;
      const result = await Promise.race([
        pending,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
        }),
      ]);
      clearTimeout(timer);
      if (result === null) {
        log({ ev: 'send_timed_out', ref, asked });
        void pending.then((late) => {
          log({ ev: 'send_returned_late', ref, status: late.status });
          onLate?.(late);
        });
        if (!asked) {
          const kill = setTimeout(
            () => {
              if (returned || asked) return;
              log({ ev: 'send_unchecked_kill', ref });
              process.kill(process.pid, 'SIGKILL');
            },
            Math.max(0, window.leaseEnd - performance.now()),
          );
          kill.unref();
          void pending.then(() => clearTimeout(kill));
        }
        return { kind: 'timed_out' };
      }
      if (!asked && result.status === 'sent') log({ ev: 'send_unchecked', ref });
      return { kind: 'returned', result, asked, saidYes, held };
    },
    quarantineEnd(startedAt, senderSeconds) {
      return startedAt + Math.max(quarantineSeconds, senderSeconds ?? 0) * 1000;
    },
  };
}

export async function eachLimited<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      if (item !== undefined) await work(item);
    }
  });
  await Promise.all(lanes);
}
