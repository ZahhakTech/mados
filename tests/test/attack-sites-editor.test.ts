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

const check = (name: string) => attackCheck('sites-editor.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('parked editor steps', () => {
  it("regression: the editor's form block offers the Sub-account's forms to choose (sites.editor.browser.ac6)", async () => {
    await check("the form block's setting offers the Sub-account's forms");
  }, T);

  it("regression: the editor's tab taken to another website ends its session, freeing the page (sites.editor.browser.ac9)", async () => {
    await check("the editor's tab taken to another website ends its session, freeing the page");
  }, T);
});
