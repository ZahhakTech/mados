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

const check = (name: string) => attackCheck('write-ai-screens.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('the Conversations reply, a text', () => {
  it("the next reply is written from the conversation by reference; Insert puts the model's words in exactly, as text, after what was typed; the draft is saved; the text goes as written; one charge", () =>
    check("a text reply: the box writes the next reply from the conversation, Insert puts the model's words in exactly as text after what was typed, the draft is saved and the text goes as written; one charge"), T);
  it("a rewrite works on the box's words, Discard keeps the box, Replace takes their place; a tone, a length and a language reach the ask", () =>
    check("a text reply: a rewrite works on the box's words, Discard keeps the box, Replace takes their place; a tone, a length and a language reach the ask"), T);
});

describe('the next reply and the limit', () => {
  it('nothing said yet: the one-click next reply is disabled with why on hover, the disabled button and Enter on an empty box send nothing, and once the Contact texts the button enables and writes the next reply', () =>
    check('nothing said in the conversation yet: the one-click next reply is shown disabled with why on it, Enter on an empty box sends nothing, and once the Contact says something the button writes the next reply'), T);
  it("a text's suggestion shows N/160, a warning only when longer than 160 (not at 160), and Insert puts it in uncut; an email's suggestion shows no count", () =>
    check("a suggestion shows its length against the place's limit (a text's 160), as a warning only when it is longer; it is never cut; a place with no limit shows no count"), T);
});

describe('the Conversations reply, an email', () => {
  it("Insert and Replace put a hostile answer (script, img onerror, javascript: links, HTML) into the editor as text, and the email sent holds it escaped", () =>
    check("an email reply: Insert and Replace put the model's words into the editor as text, never markup, and the email sent holds them escaped"), T);
});

describe('Stop and the Wallet', () => {
  it('Stop after the ask was sent: the late answer is never shown or inserted, the next ask shows its own answer, each charged once', () =>
    check('Stop after the ask was sent: the late answer is never shown or inserted, the next ask shows its own answer, and the stopped one is charged once'), T);
  it('Stop, and nothing more: the late answer never shows, even after the panel is closed and opened again', () =>
    check('Stop, and nothing more: the late answer never shows, even after the panel is closed and opened again'), T);
  it("an empty Wallet: said in the Wallet's words, no suggestion, nothing put in the reply, no model asked; funded again, the same panel writes", () =>
    check("an empty Wallet: the box says so in the Wallet's words, shows no suggestion and puts nothing in the reply"), T);
});

describe('the keyboard and a screen reader', () => {
  it('Tab reaches the button, Enter opens the panel, focus goes into the box, every control has a name, Tab reaches Insert, Escape closes it and puts nothing in', () =>
    check('the keyboard and a screen reader: the box opens from its button with Enter, focus goes into it, every control has a name, Tab reaches Insert and Escape closes it'), T);
  it('regression: Escape closes the panel and leaves focus nowhere (on the page body), not on its button or the reply box', () =>
    check('closing the panel with Escape, nothing inserted, gives focus back to its button or the reply box'), T);
  it('dictation in the box: Esc while recording cancels the recording and leaves the panel open; the words said go into the description', () =>
    check('dictation in the box: the words said go into the description, Esc while recording cancels the recording and leaves the panel open'), T);
  it('on a phone (390px) the panel opens inside the screen and Insert can be tapped', () => check('on a phone (390px): the button opens the panel inside the screen, and Insert can be tapped'), T);
});

describe('no feature lost, and the other places', () => {
  it("snippets, merge fields, emoji, attachments, dictation, schedule, Send and the comment mode are beside the new button in a text and an email; a merge field and an emoji go in after the AI's words", () =>
    check("nothing of the reply box is lost: snippets, merge fields, emoji, attachments, dictation, schedule and Send are beside the new button, in a text and an email, and a merge field goes in after the AI's words"), T);
  it("the Ticket's reply has the box, asked by the Ticket's conversation and Contact, and the model is given that conversation alone", () =>
    check("the Ticket's reply has the box, grounded in the Ticket's conversation"), T);
  it('the review reply: a described reply with no Record and no conversation, Insert and Replace, nothing posted, and Suggest with AI still one click', () =>
    check('the review reply: the box writes from a description with no Record and no conversation, Insert and Replace fill the reply, nothing is posted, and Suggest with AI still writes in one click'), T);
});
