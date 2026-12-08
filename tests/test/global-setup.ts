// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { workspaceRoot } from '@mados/db';
import type { TestProject } from 'vitest/node';
import { loadFeatureLists } from '../src/acceptance/index.ts';
import { filePool } from '../src/acceptance/pool.ts';
import { dropHarnessDatabases, dropStaleHarnessDatabases, startRun } from '../src/database.ts';
import { selection } from '../src/plan.ts';
import { buildTemplate } from '../src/template.ts';
import { WEB_BUILD_ENV, buildWebApp } from '../src/web-build.ts';

function sharedPool(root: string, share: { run: string; features: ReadonlySet<string> }): string {
  const base = path.join(root, 'tests', '.check', 'acceptance-pool');
  mkdirSync(base, { recursive: true });
  for (const name of readdirSync(base)) if (name !== share.run) rmSync(path.join(base, name), { recursive: true, force: true });
  const pool = path.join(base, share.run);
  mkdirSync(path.join(pool, 'claims'), { recursive: true });
  mkdirSync(path.join(pool, 'done'), { recursive: true });
  for (const feature of loadFeatureLists(path.join(root, 'features')).flatMap((list) => list.features)) {
    if (share.features.has(feature.id)) continue;
    try {
      writeFileSync(path.join(pool, 'claims', feature.id), 'another machine', { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  return pool;
}

declare module 'vitest' {
  export interface ProvidedContext {
    acceptancePool: string;
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const run = startRun();
  await dropStaleHarnessDatabases();
  const started = performance.now();
  const [, web] = await Promise.all([
    buildTemplate(),
    buildWebApp(run).catch((error: unknown) => {
      console.log(`WEB the web app's build failed, so every harness starts a dev server of its own as before: ${String(error).slice(0, 2000)}`);
      return null;
    }),
  ]);
  if (web !== null) {
    process.env[WEB_BUILD_ENV] = web;
    console.log(`WEB the web app is built once for this run (development build, ${Math.round(performance.now() - started)} ms with the template) at ${web}`);
  }
  const { share } = selection();
  const pool = share ? sharedPool(workspaceRoot(), share) : mkdtempSync(path.join(tmpdir(), 'mados-acceptance-'));
  project.provide('acceptancePool', pool);
  const watch = share
    ? setInterval(() => {
        const reader = filePool(pool);
        for (const id of share.features) reader.read(id);
      }, 2_000)
    : undefined;
  watch?.unref();
  return async () => {
    clearInterval(watch);
    if (!share) rmSync(pool, { recursive: true, force: true });
    if (web !== null) rmSync(web, { recursive: true, force: true });
    await dropHarnessDatabases();
  };
}
