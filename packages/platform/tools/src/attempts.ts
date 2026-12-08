// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import type { ClientBase } from 'pg';

export interface AttemptRule {
  readonly slowAfter: number | null;
  readonly pauseAfter: number;
  readonly pauseMs: number;
  readonly quietMs: number;
}

export interface AttemptLimit {
  readonly name: string;
  readonly per: 'place' | 'account';
  readonly rule: AttemptRule;
  readonly past: 'refuse' | 'quiet' | 'skip';
  readonly onPass: 'reset' | 'give-back' | 'none';
  readonly message: string;
}

export type Counted = { n: number } | { held: true; wait: number } | { skipped: true; wait: number };

export interface Attempts {
  count(limit: AttemptLimit, key: string): Promise<Counted>;
  passed(limit: AttemptLimit, key: string): Promise<void>;
  tellOnce(limit: AttemptLimit, key: string, notify?: (db: ClientBase) => Promise<void>): Promise<boolean>;
}

const NAME = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;

export function defineAttemptLimit(limit: AttemptLimit): AttemptLimit {
  const { name, rule } = limit;
  const whole = (n: number) => Number.isSafeInteger(n) && n >= 1;
  if (!NAME.test(name)) throw new Error(`attempt limit ${name}: a name is "<area>.<what>", lower case`);
  if (!whole(rule.pauseAfter) || !whole(rule.pauseMs) || !whole(rule.quietMs)) throw new Error(`attempt limit ${name}: pauseAfter, pauseMs and quietMs are whole numbers above 0`);
  if (rule.slowAfter !== null && (!whole(rule.slowAfter) || rule.slowAfter >= rule.pauseAfter)) throw new Error(`attempt limit ${name}: slowAfter is a whole number below pauseAfter, or null`);
  if (limit.message.trim() === '') throw new Error(`attempt limit ${name}: says what a refused attempt does instead`);
  return Object.freeze({ ...limit, rule: Object.freeze({ ...rule }) });
}

export function attemptKeyHash(limit: Pick<AttemptLimit, 'name'>, key: string): string {
  return createHash('sha256').update(`${limit.name}\n${key}`, 'utf8').digest('hex');
}

export function sameAttemptLimit(a: AttemptLimit, b: AttemptLimit): boolean {
  return (
    a.name === b.name &&
    a.per === b.per &&
    a.past === b.past &&
    a.onPass === b.onPass &&
    a.message === b.message &&
    a.rule.slowAfter === b.rule.slowAfter &&
    a.rule.pauseAfter === b.rule.pauseAfter &&
    a.rule.pauseMs === b.rule.pauseMs &&
    a.rule.quietMs === b.rule.quietMs
  );
}
