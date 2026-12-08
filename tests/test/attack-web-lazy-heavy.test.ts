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

const check = (name: string) => attackCheck('web-lazy-heavy.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('heavy parts load where they are drawn', () => {
  it('signed out, the sign-in page loads no softphone; the signed-in Contacts list loads none of PDF.js, the PDF view, Tiptap, the reply box, New message or the document parts, while the softphone loads after the shell and opens from its button', () =>
    check('signed out, the sign-in page loads no softphone; the signed-in Contacts list loads none of PDF.js, the PDF view, Tiptap, the reply box, New message or the document parts, while the softphone loads after the shell and opens from its button'), T);
  it("regression: the signed-in Contacts list loads none of Write with AI, a conversation's thread or the inbox list, its softphone opened too", () =>
    check("the signed-in Contacts list loads none of Write with AI, a conversation's thread or the inbox list, its softphone opened too"), T);
  it("a Contact's page loads its thread, reply box and New message with them and draws them; Write with AI in the reply box writes; the Call button opens the softphone at the Contact; New message opens for a Contact never written to", () =>
    check("a Contact's page loads its thread, reply box and New message with them and draws them; Write with AI in the reply box writes; the Call button opens the softphone at the Contact; New message opens for a Contact never written to"), T);
  it("an Opportunity's documents card loads Send document and a document's panel with it, and Send document opens", () =>
    check("an Opportunity's documents card loads Send document and a document's panel with it, and Send document opens"), T);
  it('an invoice loads PDF.js only when its PDF is opened, and the PDF draws; one that does not parse shows the error notice', () =>
    check('an invoice loads PDF.js only when its PDF is opened, and the PDF draws; one that does not parse shows the error notice'), T);
  it("a Contact's conversation opened from the Contacts list in the app loads its thread, reply box and New message then and draws them", () =>
    check("a Contact's conversation opened from the Contacts list in the app loads its thread, reply box and New message then and draws them"), T);
  it("the inbox's row names the Contact and opening it draws the thread and the reply box", () =>
    check("the inbox's row names the Contact and opening it draws the thread and the reply box"), T);
  it("a Contact's note box reached from the Contacts list loads Write with AI when drawn; it writes, Insert fills the note and Add note keeps it", () =>
    check("a Contact's note box reached from the Contacts list loads Write with AI when drawn; it writes, Insert fills the note and Add note keeps it"), T);
  it("a call ringing for Sam rings on the Contacts list and on Opportunities with the caller's name, loading no thread or inbox list on Contacts; Decline stops it there and the caller hanging up stops it on the other", () =>
    check("a call ringing for Sam rings on the Contacts list and on Opportunities with the caller's name, loading no thread or inbox list on Contacts; Decline stops it there and the caller hanging up stops it on the other"), T);
});
