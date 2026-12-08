// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Captured, ProviderFailure } from '../../tests/src/fakes.ts';

export type FakePayout = Captured<{ amountMicros: number; currency: string; destination: string; idempotencyKey?: string }>;

export interface PayoutsFake {
  readonly payouts: FakePayout[];
  failPayoutOf(amountMicros: number, failure: ProviderFailure): void;
  payoutBehaveNext(behaviour: 'timeout-after-accept'): void;
  settleUnknownPayouts(): string[];
}

export function payoutsFake(h: Harness): PayoutsFake {
  const target = (h.fakes as unknown as Record<string, object | undefined>)['payments'] ?? {};
  return new Proxy(target, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property, object);
      if (value === undefined && typeof property === 'string') {
        throw new Error(`the harness's fake payment provider has no "${property}" yet; acceptance/_support/fakes-payouts.ts says what it must do`);
      }
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(object) : value;
    },
  }) as unknown as PayoutsFake;
}

export function payoutsReady(h: Harness): boolean {
  const target = (h.fakes as unknown as Record<string, Record<string, unknown> | undefined>)['payments'];
  return target !== undefined && Array.isArray(target['payouts']);
}

export function payoutsSince(h: Harness, mark: number): FakePayout[] {
  return payoutsFake(h).payouts.slice(mark);
}
