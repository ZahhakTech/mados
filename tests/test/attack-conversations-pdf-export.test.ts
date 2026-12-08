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

const check = (name: string) => attackCheck('conversations-pdf-export.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('who may export', () => {
  it('a Role without export in Conversations is refused and makes no file', async () => {
    await check('a Role without export in Conversations is refused and makes no file');
  }, T);

  it('an assigned-only User gets not_found for a Contact she does not see, and makes no file', async () => {
    await check('an assigned-only User gets not_found for a Contact she does not see, and makes no file');
  }, T);

  it('an App without the export scope is refused', async () => {
    await check('an App without the export scope is refused');
  }, T);

  it("Sam's private mailbox mail is left out of Kim's PDF", async () => {
    await check("Sam's private mailbox mail is left out of Kim's PDF");
  }, T);
});

describe('isolation', () => {
  it("an export from Acme never shows Birch's Contact or text", async () => {
    await check("an export from Acme never shows Birch's Contact or text");
  }, T);

  it("a Birch conversation's id answers not_found in Acme, alone or beside one of Acme's, and makes no file", async () => {
    await check("a Birch conversation's id answers not_found in Acme, alone or beside one of Acme's, and makes no file");
  }, T);
});

describe('every kind of entry', () => {
  it("texts in and out show the Contact's name as heading, who wrote each, SMS, Received and Sent", async () => {
    await check("texts in and out show the Contact's name as heading, who wrote each, SMS, Received and Sent");
  }, T);

  it('an email shows its subject, From, To and Cc', async () => {
    await check('an email shows its subject, From, To and Cc');
  }, T);

  it('a logged call shows its result, outcome and duration', async () => {
    await check('a logged call shows its result, outcome and duration');
  }, T);

  it('a call shows at the time and on the day of the Sub-account time zone', async () => {
    await check('a call shows at the time and on the day of the Sub-account time zone');
  }, T);

  it('with the Sub-account on Tokyo time, a call logged at 21:47 UTC on 10 November shows at 06:47 under 11 November', async () => {
    await check('with the Sub-account on Tokyo time, the call shows at 06:47 on Wednesday 11 November');
  }, T);

  it('a Telegram message shows its channel, sender and text', async () => {
    await check('a Telegram message shows its channel, sender and text');
  }, T);

  it("a file's name and size show", async () => {
    await check("a file's name and size show");
  }, T);

  it('a blocked send shows its reason line', async () => {
    await check('a blocked send shows its reason line');
  }, T);

  it('internal comments are left out', async () => {
    await check('internal comments are left out');
  }, T);

  it('entryCount is the entries the PDF lists', async () => {
    await check('entryCount is the entries the PDF lists');
  }, T);

  it('one conversation is named conversation-<contact>-<date>.pdf and served as a PDF', async () => {
    await check('one conversation is named conversation-<contact>-<date>.pdf and served as a PDF');
  }, T);
});

describe('volume', () => {
  it('a 2,000-message thread exports within 30 s with a Page N of M footer on every page', async () => {
    await check('a 2,000-message thread exports within 30 s with a Page N of M footer on every page');
  }, T);
});

describe('hostile text', () => {
  it('markup and JSON show as plain text', async () => {
    await check('hostile text: markup and JSON show as plain text');
  }, T);

  it('the file carries no link, annotation, action or script', async () => {
    await check('hostile text: the file carries no link, annotation, action or script');
  }, T);

  it('bidi controls are dropped from the body and the name', async () => {
    await check('hostile text: bidi controls are dropped from the body and the name');
  }, T);

  it('an unbroken 5,000-character token exports', async () => {
    await check('hostile text: an unbroken 5,000-character token exports');
  }, T);

  it('an unbroken 5,000-character token prints whole', async () => {
    await check('hostile text: an unbroken 5,000-character token prints whole');
  }, T);

  it('emoji and an Arabic word print as themselves, a Chinese word as one U+FFFD', async () => {
    await check('hostile text: emoji and an Arabic word print as themselves, a Chinese word as one U+FFFD');
  }, T);

  it('an unbroken 10,000-character token exports', async () => {
    await check('hostile text: an unbroken 10,000-character token exports');
  }, T);

  it('a 30,000-character body of words is cut at 20,000 with its note', async () => {
    await check('hostile text: a 30,000-character body of words is cut at 20,000 with its note');
  }, T);

  it('a 30,000-character body whose first 20,000 are one unbroken run is kept whole', async () => {
    await check('hostile text: a 30,000-character body whose first 20,000 are one unbroken run is kept whole');
  }, T);

  it('regression: a 30,000-character body whose first 20,000 are one unbroken run exports as a PDF within the render limit, cut with its note', async () => {
    await check('hostile text: a 30,000-character body whose first 20,000 are one unbroken run exports, cut with its note');
  }, T);

  it('an email whose HTML holds links and a script, and whose subject looks like markup, prints them as plain text with no link in the file', async () => {
    await check('hostile text: an email whose HTML holds links and a script, and whose subject looks like markup, prints them as plain text with no link in the file');
  }, T);

  it('one conversation holding every hostile body exports', async () => {
    await check('hostile text: one conversation holding every hostile body exports');
  }, T);
});

describe('more cases', () => {
  it('a Role with view and export in Conversations but no view in Contacts reads the conversation', async () => {
    await check('a Role with view and export in Conversations but no view in Contacts reads the conversation');
  }, T);

  it('regression: a Role with view and export in Conversations but no view in Contacts exports a PDF naming the Contact by an address or "Contact"', async () => {
    await check('a Role with view and export in Conversations but no view in Contacts exports a PDF naming the Contact by an address or "Contact"');
  }, T);

  it('an email with a 20,000-character unbroken subject and a long To and Cc list exports, those lines cut with "…", every page with its footer', async () => {
    await check('an email with a 20,000-character unbroken subject and a long To and Cc list exports, those lines cut with "…", every page with its footer');
  }, T);

  it('a body of 120 short lines shows all 120 across pages, none dropped', async () => {
    await check('a body of 120 short lines shows all 120 across pages, none dropped');
  }, T);
});

describe('fallback fonts and activity', () => {
  it('regression: two Arabic words that share dotless letter shapes copy out of a PDF with their distinct dotted letters', async () => {
    await check('two Arabic words with the same dotless shapes retain their own letters in the PDF');
  }, T);

  it('regression: Arabic names and text read back from the PDF with no stray control characters among their letters', async () => {
    await check('Arabic text and names read back from the PDF with no control characters among their letters');
  }, T);

  it('emoji, Arabic and Hebrew names and text, and extra Latin, Greek and Cyrillic letters print as themselves, in Noto fonts', async () => {
    await check('emoji, Arabic and Hebrew names and text, and extra Latin, Greek and Cyrillic letters print as themselves, in Noto fonts');
  }, T);

  it('a Chinese word still prints as one U+FFFD and the header says Chinese, Japanese and Korean cannot be shown yet; a PDF without them says nothing', async () => {
    await check('a Chinese word still prints as one U+FFFD and the header says Chinese, Japanese and Korean cannot be shown yet; a PDF without them says nothing');
  }, T);

  it('the Contact\'s note and Task show on lines of their own with their kind and time, in time order among the messages; the comment stays out', async () => {
    await check('the Contact\'s note and Task show on lines of their own with their kind and time, in time order among the messages; the comment stays out');
  }, T);

  it('a date range that leaves out the note leaves it out of the PDF and keeps the messages in range', async () => {
    await check('a date range that leaves out the note leaves it out of the PDF and keeps the messages in range');
  }, T);

  it('a Role that may not view Contacts exports the messages alone, with no activity lines', async () => {
    await check('a Role that may not view Contacts exports the messages alone, with no activity lines');
  }, T);

  it('another Sub-account\'s notes never show, even on a Contact there with the same phone and email', async () => {
    await check('another Sub-account\'s notes never show, even on a Contact there with the same phone and email');
  }, T);
});

describe('blank pages', () => {
  it('a thread whose last text grows one line at a time, 0 to 120 extra lines, never has a page blank apart from its footer', async () => {
    await check("a thread whose last text grows one line at a time, 0 to 120 extra lines, never has a page blank apart from its footer");
  }, 600_000);
});

describe('every surface', () => {
  it('the same export over MCP and the CLI makes a PDF', async () => {
    await check('the same export over MCP and the CLI makes a PDF');
  }, T);
});
