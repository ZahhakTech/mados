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

const check = (name: string) => attackCheck('write-ai-3.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('a note grounded in its Record (recordId)', () => {
  it('each kind (Contact, Company, Opportunity, Task, Project) is read by name, with no phone or email; one draft is one charge', () =>
    check('a note grounded in each kind of Record reads it by name, with no phone or email; one draft is one charge'), T);
  it("regression: a Record's tag ids, an Opportunity's stage ids and the User who completed a Task do not reach the model", () =>
    check('no id reaches the model with a Record (its tags, stage history, who completed a Task)'), T);
  it("regression: a Contact's phone, email and users custom fields do not reach the model", () => check("a Contact's phone, email and user custom fields do not reach the model"), T);
  it('a field the Role hides never reaches the model', () => check('a field the Role hides never reaches the model; the same field reaches it under a Role that shows it'), T);
  it("another Sub-account's (Birch) and another Account's (Juniper) Record is not_found for every action, no model call, nothing charged", () =>
    check("another Sub-account's and another Account's Record is not_found, with no model call and nothing charged"), T);
  it('under "assigned to me only" a Contact out of reach is not_found, and one the User owns is read', () =>
    check('under "assigned to me only" a Contact the User cannot open is not_found, and one they own is read'), T);
  it("a custom object's Record is invalid_input before any model call", () => check("a custom object's Record is refused before any model call, and the same note without it drafts"), T);
  it("an empty Wallet refuses in the Wallet's words, no model call, nothing charged", () => check("an empty Wallet refuses a note grounded in a Record in the Wallet's words, with no model call"), T);
  it('regression: a Role with Opportunities and no Contacts view drafts with Write with AI, the Opportunity note box and a box with no Record', () =>
    check('a Role with Opportunities and no Contacts drafts a note for an Opportunity, and a text with no Record'), T);
});

describe('a Member of the portal', () => {
  it("cannot draft or dictate through the business's AI; no model call, nothing charged", () =>
    check("a Member of the portal cannot draft or dictate through the business's AI, and nothing is charged"), T);
});

describe('the box in the workflow builder', () => {
  it('an email step: beside the merge fields; Insert puts a hostile answer after the body, merge field kept, saved exactly; the picker still adds after it; the email sent holds it escaped with the merge field filled', () =>
    check("a workflow email step: the box sits beside the merge fields, Insert puts a hostile answer after the body with its merge field kept, and the email sent holds it escaped"), T);
  it("a text step's Replace keeps a merge field exactly and its count follows; a note step's Insert goes after its words; the workflow publishes", () =>
    check("a workflow text step and note step: Replace keeps a merge field exactly, Insert goes after a note's words, and both save"), T);
  it("regression: a key pressed in the box's tone list does not open the canvas Search behind it", () =>
    check("a workflow step's box with its tone list open: Shift F types nothing into the canvas, and Search does not open"), T);
  it("regression: a key pressed in a step's own account list does not open the canvas Search behind it", () =>
    check("a workflow step's Channel list open: Shift F does not open the canvas Search"), T);
  it("a published workflow's step: Insert changes only the draft; the live version keeps the old body", () =>
    check("a published workflow's step: Insert changes only its draft; the live version keeps the old body until the next publish"), T);
  it('a view-only Role sees neither the box nor the merge fields', () => check('a workflow step under a view-only Role shows neither the box nor the merge fields'), T);
});

describe("a Record's note", () => {
  it("a Contact's note asks by the Contact; a hostile answer goes after the words, is saved exactly and shows as words", () =>
    check("a Contact's note: the box asks by the Contact, Insert puts a hostile answer after the note's words, Add note saves it exactly and the timeline shows it as words"), T);
  it("a custom object's note asks with no Record", () => check("a custom object's note: the box asks with no Record"), T);
});

describe("a Record's note, a very long answer", () => {
  it('saved whole, or refused in plain words with the text kept', () =>
    check("a very long answer in a Contact's note: saved whole, or refused in plain words with the text kept in the box"), T);
});

describe("a snippet's body", () => {
  it('beside the merge fields; Escape closes only the box, not the dialog; Insert after the words; Save keeps a hostile answer and a merge field exactly', () =>
    check("a snippet's body: the box and the merge fields sit together, Escape closes only the box, Insert goes after the words, and Save keeps a hostile answer and a merge field exactly"), T);
});

describe('a staff community post', () => {
  it("beside the post's options; a hostile answer is posted exactly and shows as words", () =>
    check("a staff community post: the box sits beside the post's options, a hostile answer is posted exactly and shows as words"), T);
});
