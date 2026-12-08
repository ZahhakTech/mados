// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createJobRunner, type JobRunner } from '@mados/engine';
import { opportunityImportJobs } from '@mados/opportunities';
import { defineHarnessModule } from './define.ts';

export default defineHarnessModule({
  name: 'jobs',
  compose({ pools, runtime, onError }) {
    const start = (): JobRunner => createJobRunner({ batchSources: [opportunityImportJobs], migrator: pools.migrator, runtime, pollMs: 50, startAfterMs: 400, onError: (error) => onError('engine.jobs (runner)', error) });
    let runner = start();
    return {
      tools: [],
      drain: () => runner.drain('account'),
      settle: () => runner.drain('scoped'),
      close: () => runner.stop(),
      async restart() {
        await runner.stop();
        runner = start();
      },
    };
  },
});
