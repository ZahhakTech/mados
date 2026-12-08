// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { workspaceRoot } from '@mados/db';
import { it } from 'vitest';
import { acceptanceTemplate, loadFeatureLists, type BindingFile } from '../src/acceptance/index.ts';
import { boot } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

it('checks the complete warm-up delivery schedule when the first batch starts just before midnight UTC', async () => {
  const feature = loadFeatureLists(join(workspaceRoot(), 'features')).flatMap(list => list.features).find(item => item.id === 'email.warm-up');
  const step = feature?.acceptance.find(item => item.id === 'ac1');
  if (!feature || !step || typeof step.test !== 'string') throw new Error('Missing the warm-up delivery schedule acceptance step');
  const [file, key] = step.test.split('#');
  if (!file || !key) throw new Error('Invalid warm-up delivery schedule binding');
  const { default: bindings } = await import(pathToFileURL(join(workspaceRoot(), file)).href) as BindingFile;
  const run = bindings[key];
  if (!run) throw new Error('Missing the warm-up delivery schedule binding');
  const start = new Date();
  start.setUTCDate(start.getUTCDate() + 1);
  start.setUTCHours(23, 59, 30, 0);
  const h = await boot({ template: await acceptanceTemplate(), engine: true, now: () => start.getTime() });
  try {
    await run({ h, feature, step, expect: acceptanceExpect });
  } finally {
    await h.close();
  }
}, 360_000);
