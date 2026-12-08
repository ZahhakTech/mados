// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { describe, expect, it } from 'vitest';
import { subject } from '../src/seed.ts';

describe('seeded sign-in subjects', () => {
  it('are unique across thousands made at once, and numeric like Zitadel’s', () => {
    const made = Array.from({ length: 5000 }, () => subject());
    expect(new Set(made).size).toBe(made.length);
    for (const one of made) expect(one).toMatch(/^3\d{18}$/);
  });
});
