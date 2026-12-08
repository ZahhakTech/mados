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

const check = (name: string) => attackCheck('write-ai-gaps.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('a community post emailed to its Members', () => {
  it("the draft lands in the post, the model gets only the place and the brief (no Member's street, postcode, phone, email or id), and each Member's email carries the draft", () =>
    check("a community post written with the box and emailed to its Members: the draft lands in the post, the model gets only the place and the brief, and each Member's email carries the draft"), T);
});

describe('a snippet used in a conversation reply', () => {
  it("the draft lands in the snippet, the model gets only the place and the brief, picking and sending it calls no model, and the text sent carries the draft with its merge field filled", () =>
    check("a snippet written with the box and used in a conversation reply: the draft lands in the snippet, the model gets only the place and the brief, picking and sending it calls no model, and the text sent carries the draft with its merge field filled"), T);
  it("rewritten in the reply's box: the model gets the Contact's name and the conversation but no street, postcode, phone, email or id, and the text sent carries the rewrite", () =>
    check("a snippet in the reply rewritten with the reply's box: grounded in the conversation and the Contact, the model gets her first name and the words but no street, postcode, phone, email or id, and the text sent carries the rewrite"), T);
});
