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

const check = (name: string) => attackCheck('sites-generate.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('a worker restarting mid-run', () => {
  it('a step killed after the model answered is taken up by its rescue, asking no unit twice and charging once', () => check('a step killed after the model answered is taken up by its rescue, asking no unit twice and charging once'), T);
});

describe('retry', () => {
  it('Retry pressed twice at once goes on once', () => check('Retry pressed twice at once goes on once'), T);
});

describe('isolation', () => {
  it("another Sub-account and another project's editor cannot read, retry, discard or follow the run", () => check("another Sub-account and another project's editor cannot read, retry, discard or follow the run"), T);
});

describe('hostile and broken model output', () => {
  it('hostile model output never reaches a page as something that runs, a broken answer being asked again', () => check('hostile model output never reaches a page as something that runs, a broken answer being asked again'), T);
  it('a broken answer every time stops the run cleanly, keeping what it made', () => check('a broken answer every time stops the run cleanly, keeping what it made'), T);
});

describe('Wallet holds', () => {
  it('an empty Wallet refuses before anything starts', () => check('an empty Wallet refuses before anything starts'), T);
  it('a try that kept nothing is charged nothing, whether it stops or is discarded', () => check('a try that kept nothing is charged nothing, whether it stops or is discarded'), T);
});
