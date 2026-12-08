// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

const check = (name: string) => attackCheck('editor-components.ts', name, { h, expect: acceptanceExpect, given: { run: 'kim', leak: 'yes' } });
const T = 600_000;

describe('a component holding the editor token', () => {
  it('still runs as the probe must', () => check('the probe ran'), T);
  it('publishes the Site, which the publish check catches', async () => {
    await expect(check('the Site is not published')).rejects.toThrow(/the live version stays/);
  }, T);
  it('shows the token, which the token check catches', async () => {
    await expect(check('the token stays out of reach')).rejects.toThrow(/no token where the component reaches \(found/);
  }, T);
});
