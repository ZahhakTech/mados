// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = (name: string) => attackCheck('sites-seo.ts', name, { h, expect: acceptanceExpect });

describe('parked Sites SEO steps', () => {
  it('regression: the SEO warnings of a page the Site does not hold are refused as not found, as every page tool does (sites.seo.audit.ac6)', async () => {
    await check('the warnings of an unknown page are not found');
  }, 300_000);
});
