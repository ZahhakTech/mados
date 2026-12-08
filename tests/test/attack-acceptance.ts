// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { isDeepStrictEqual } from 'node:util';
import { expect as vexpect } from 'vitest';
import type { Expect } from '../src/acceptance/types.ts';

export const acceptanceExpect: Expect = {
  ok(condition, message) {
    vexpect(Boolean(condition), message).toBe(true);
  },
  equal(actual, expected, message) {
    vexpect(isDeepStrictEqual(actual, expected), `${message}: ${JSON.stringify(actual)} is not ${JSON.stringify(expected)}`).toBe(true);
  },
  done<T>(outcome: Parameters<Expect['done']>[0], message: string): T {
    if (!outcome.ok) throw new Error(`${message}: ${JSON.stringify(outcome.error)}`);
    return outcome.data as T;
  },
  refused(outcome, code, message) {
    vexpect(outcome.ok ? 'ok' : outcome.error.code, message).toBe(code);
  },
};
