// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { describe, expect, it } from 'vitest';
import { billedItems, formatMinor, roundDownToMinor, uuidv7 } from '../src/index.ts';

describe('money in millionths', () => {
  it('rounds down to cents, or whole yen, keeping the remainder in the Wallet', () => {
    expect(roundDownToMinor(24_992_350n, 2)).toBe(24_990_000n);
    expect(24_992_350n - roundDownToMinor(24_992_350n, 2)).toBe(2_350n);
    expect(roundDownToMinor(1_999_999n, 0)).toBe(1_000_000n);
    expect(roundDownToMinor(675n, 2)).toBe(0n);
    expect(roundDownToMinor(-1n, 2)).toBe(-10_000n);
    expect(() => roundDownToMinor(1n, 7)).toThrow(RangeError);
  });

  it('shows amounts in the minor unit, never more than there is', () => {
    expect(formatMinor(24_990_000n)).toBe('$24.99');
    expect(formatMinor(24_999_999n)).toBe('$24.99');
    expect(formatMinor(-25_100_000n)).toBe('-$25.10');
    expect(formatMinor(1_500_000n, 0, '¥')).toBe('¥1');
  });

  it('splits AI usage into input and output tokens and drops empty parts', () => {
    expect(billedItems('ai', 13_000n, 600n)).toEqual([
      { item: 'ai.in', units: 13_000n },
      { item: 'ai.out', units: 600n },
    ]);
    expect(billedItems('ai', 0n, 0n)).toEqual([]);
    expect(billedItems('sms.out', 0n, 0n)).toEqual([]);
    expect(billedItems('voice.out', 13n, 0n)).toEqual([{ item: 'voice.out', units: 13n }]);
  });

  it('makes UUIDv7 ids that sort in creation order', () => {
    const ids = Array.from({ length: 2000 }, () => uuidv7());
    expect([...ids].sort()).toEqual(ids);
    expect(ids.every((x) => /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(x))).toBe(true);
  });
});
