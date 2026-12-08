// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { defineConfig } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

function webPort(): number {
  const fromEnv = process.env['PORT_WEB'];
  if (fromEnv) return Number(fromEnv);
  const envFile = fileURLToPath(new URL('../../../.env.worktree', import.meta.url));
  const line = existsSync(envFile) ? readFileSync(envFile, 'utf8').match(/^PORT_WEB=(\d+)$/m) : null;
  if (line?.[1]) return Number(line[1]);
  throw new Error('No web port. Run pnpm db:worktree create, or set PORT_WEB');
}

const port = webPort();

export default defineConfig({
  testDir: '.',
  snapshotPathTemplate: '{testDir}/__screenshots__/{testFilePath}/{arg}-{platform}{ext}',
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env['CI'],
  reporter: [['list']],
  outputDir: '../.check/playwright',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    channel: process.env['PLAYWRIGHT_CHANNEL'] ?? 'chrome',
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    locale: 'en-GB',
    timezoneId: 'Europe/London',
    colorScheme: 'light',
    reducedMotion: 'reduce',
    trace: 'retain-on-failure',
  },
  expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.002, animations: 'disabled', caret: 'hide' } },
  webServer: {
    command: `vite build --mode test && vite preview --host 127.0.0.1 --strictPort --port ${port}`,
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: !process.env['CI'],
    timeout: 120_000,
  },
});
