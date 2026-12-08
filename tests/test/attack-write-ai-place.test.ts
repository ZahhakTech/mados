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

const check = (name: string) => attackCheck('write-ai-place.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('a workflow step says its place', () => {
  it("an email step's body: the ask names an email's body, the model is told the brief, then no subject line; the body saves", () =>
    check("a workflow email step's body: the ask names an email's body as its place, with the brief alone; the model is told the brief, then an email's body with no subject line"), T);
  it("an email step's Subject has its own box: one line, merge field kept, a subject line said, saved", () =>
    check("a workflow email step's Subject: its own box writes one line, keeps a merge field, says it is a subject line, and the step saves it"), T);
  it("a manual text step's message has the box: a text of at most 160 characters said, merge field kept, saved", () =>
    check("a workflow manual text step: its message has a box that says a text of at most 160 characters, keeps a merge field, and the step saves it"), T);
  it("a text step's Shorter still rewrites the body's words, and Replace saves them", () => check("a workflow text step: Shorter still rewrites the body's words, and Replace saves them"), T);
  it("regression: a rewrite (Longer) of a text step's body tells the model the place", () =>
    check("a rewrite tells the model the place: Longer on a workflow text step's body says its 160 characters"), T);
});

describe('other places say theirs', () => {
  it("an email conversation's described reply: the ask and the model say an email's body with no subject line; the conversation by reference", () =>
    check("an email conversation's described reply: the ask and the model say it is an email's body, with no subject line"), T);
  it("a social post on a 280-character network: the post's box says 280, the version's box its network and 280", () =>
    check("a social post on a 280-character network: the post's box and its version's box each say the limit, the version its network"), T);
  it("an ad's headline: the box says an ad headline of at most 40 characters", () => check("an ad's headline: its box says an ad headline of at most the network's 40 characters"), T);
  it("a review: Suggest with AI still writes in one click; an empty brief by the review still asks for the public reply", () =>
    check('a review: Suggest with AI still writes the reply in one click, and a reply by the review with an empty brief still asks for the public reply'), T);
});
