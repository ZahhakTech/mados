// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const TESTS = fileURLToPath(new URL('../../tests/', import.meta.url));

export default defineConfig({
  root: TESTS,
  test: {
    include: ['../acceptance/_proof/**/*.scratch.test.ts'],
    globalSetup: ['./test/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 600_000,
    hookTimeout: 120_000,
  },
});
