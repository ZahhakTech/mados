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

const check = (name: string) => attackCheck('form-published.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe("a builder's header after Publish", () => {
  it("regression: right after Publish a form's header reads as published: no draft-version label, and the button reads \"Published\", disabled, until a change is saved or typed (sites.form.create.ac12)", async () => {
    await check("a form's header reads as published after Publish");
  }, T);

  it("regression: right after Publish a quiz's header reads as published: no draft-version label, and the button reads \"Published\", disabled, until a change is saved or typed (sites.quiz.score.ac9)", async () => {
    await check("a quiz's header reads as published after Publish");
  }, T);
});
