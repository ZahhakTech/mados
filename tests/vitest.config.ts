// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import { testOptions } from '../tools/agent/vitest-plan.mjs';

const PART = /\/test\/acceptance\/part-\d+\.test\.ts$/;
const REPO = fileURLToPath(new URL('..', import.meta.url));
function measuredTimes(): Map<string, number> {
  try {
    const files = (JSON.parse(readFileSync(path.join(REPO, '.shard-durations.json'), 'utf8')) as { files?: Record<string, number> }).files;
    return new Map(Object.entries(files ?? {}).filter((entry): entry is [string, number] => typeof entry[1] === 'number'));
  } catch {
    return new Map();
  }
}
class PartsFirst extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const sorted = await super.sort(files);
    const times = measuredTimes();
    const rest = sorted.filter((f) => !PART.test(f.moduleId));
    if (times.size > 0) {
      const time = (f: TestSpecification) => times.get(path.relative(REPO, f.moduleId)) ?? Infinity;
      rest.sort((a, b) => (time(a) === time(b) ? 0 : time(b) - time(a)));
    }
    return [...sorted.filter((f) => PART.test(f.moduleId)), ...rest];
  }
}

const onTestMachine = process.env['MADOS_ON_TEST_MACHINE'] === '1';
const workers = Number(process.env['E2E_WORKERS'] ?? (onTestMachine ? Math.min(20, Math.round(availableParallelism() * 0.75)) : 1));
const maxWorkers = Number.isInteger(workers) && workers > 0 ? workers : 1;

const options = testOptions();
const namesScale = process.argv.slice(2).some((arg) => /(^|\/)scale\/[^/]+\.test\.ts(:\d+)?$/.test(arg));

export default defineConfig({
  test: {
    ...options,
    include: namesScale ? ['scale/**/*.test.ts'] : options.include,
    globalSetup: ['./test/global-setup.ts'],
    fileParallelism: maxWorkers > 1,
    sequence: { sequencer: PartsFirst },
    maxWorkers,
    testTimeout: 180_000,
    hookTimeout: 120_000,
  },
});
