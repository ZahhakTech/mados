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

const check = (name: string) => attackCheck('conversations-inbox-screens-3.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('the email reply editor', () => {
  it('bold, italic, a bulleted list and a link reach the sent HTML, the text part keeps the words, Ctrl+Enter sends and the box empties', async () => {
    await check("an email reply's formatting reaches the sent HTML and Ctrl+Enter sends");
  }, T);

  it('a link to a javascript: address never reaches the sent email', async () => {
    await check('a link to a javascript: address never reaches the sent email');
  }, T);

  it('a merge field and an emoji put into the editor arrive filled, and a three-line snippet keeps its lines', async () => {
    await check('a merge field and an emoji arrive filled and a snippet keeps its lines');
  }, T);

  it('regression: after a merge field is picked into an email, the cursor is back in the email after it, and the words typed next follow it', async () => {
    await check('after a merge field is picked the cursor is back in the email');
  }, T);

  it('regression: after a merge field is picked into an SMS, the cursor is back in the box after it, and the words typed next follow it', async () => {
    await check('after a merge field is picked the cursor is back in the SMS box');
  }, T);

  it('SMS and live chat keep the plain reply box, with no formatting toolbar', async () => {
    await check('SMS and chat keep the plain reply box');
  }, T);
});

describe('the New message dialog', () => {
  it('by email it shows From, Cc, Bcc, Subject and the formatted editor, and the email goes from the chosen sender with its copies and formatting', async () => {
    await check("New message's email goes from the chosen sender with Cc, Bcc and formatting");
  }, T);
});

describe('payment links', () => {
  it("made with a name, listed by it; the reply box offers switched-on links by name, as a named link in email and 'Name: address' in a text, and never for a Role without Payments or on a social comment", async () => {
    await check('payment links go in by name, as a link in email and Name: address in a text');
  }, T);
});

describe('email snippets', () => {
  it("a snippet with a subject shows an Email badge and its subject, fills an empty subject but not a typed one, and Send me a test goes to the User's own address marked [Test]", async () => {
    await check('an email snippet gives its subject when none is typed and its test goes to the User');
  }, T);
});
