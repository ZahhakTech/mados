// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { describe, it } from 'vitest';
import { featuresThroughRelay } from './attack-provider-relay-features.ts';

const EXPECTED_FAILURES: Readonly<Record<string, string>> = {};

describe("the phone list's acceptance features with our carrier behind the relay", () => {
  it('every step that runs passes, as it does directly, and every ask of the carrier and every text went through the relay', async () => {
    await featuresThroughRelay({ what: 'phone', lists: ['phone'], expectedFailures: EXPECTED_FAILURES, atLeast: { passed: 120, carrier: 250, sends: 70 } });
  }, 5_400_000);
});
