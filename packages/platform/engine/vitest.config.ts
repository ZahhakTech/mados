// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { defineConfig } from 'vitest/config';
import { testOptions } from '../../../tools/agent/vitest-plan.mjs';

export default defineConfig({
  test: {
    ...testOptions(),
    globalSetup: ['./test/global-setup.ts'],
    fileParallelism: false,
    passWithNoTests: true,
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
