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

const check = (name: string) => attackCheck('write-ai-2a.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('the email template editor', () => {
  it('a text block takes a hostile answer as plain text, after its words; the email renders it escaped and no script runs; one charge each', () =>
    check('the email template editor: a text block takes a hostile answer as plain text, after its words; the email renders it escaped and no script runs; one charge each'), T);
  it('a heading, a button and the subject take a many-line answer on one line; every other block is kept', () =>
    check('the email template editor: a heading, a button and the subject take a many-line answer on one line; every other block is kept'), T);
  it('the subject reached with Tab: Insert adds the answer after the subject and keeps it', () => check('the email template subject reached with Tab: Insert adds the answer and keeps the subject there'), T);
});

describe('an email Campaign', () => {
  it("the subject, preview text, the A/B test's second subject and the notes each take the answer, the merge-field picker still adds after it, and Save keeps them", () =>
    check("an email Campaign: the subject, preview text, the A/B test's second subject and the notes each take the answer, the merge-field picker still adds after it, and Save keeps them"), T);
  it('a sent Campaign and a published post show no box', () => check('a sent email Campaign and a published post show no Write with AI box'), T);
});

describe('a social post and an ad', () => {
  it("an account's own version takes an answer over its network's 280 characters in full, its counter and the check say so, and only that version changes", () =>
    check("a social post: an account's own version takes an answer over its network's 280 characters in full, its counter and the check say so, and only that version changes"), T);
  it("a headline takes an over-long answer on one line in full and is marked over the network's length; custom values, Add and Remove, and the Write it with AI dialog still work", () =>
    check("an ad: a headline takes an over-long answer on one line in full and is marked over the network's length; custom values, Add and Remove, and the Write it with AI dialog still work"), T);
  it("an ad's primary text reached with Tab: Insert adds the answer after its words, apart from them", () => check("an ad's primary text reached with Tab: Insert adds the answer after its words, apart from them"), T);
});
