// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { describe, it } from 'vitest';
import { featuresThroughRelay } from './attack-provider-relay-features.ts';

const EXPECTED_FAILURES: Readonly<Record<string, string>> = {};

describe("the email list's acceptance features with our sending behind the relay", () => {
  it('every step that runs passes, as it does directly, and every email our sending took went through the relay', async () => {
    await featuresThroughRelay({ what: 'email', lists: ['email'], relay: { email: true }, expectedFailures: EXPECTED_FAILURES, atLeast: { passed: 110, emails: 500 } });
  }, 5_400_000);
});
