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

const check = (name: string) => attackCheck('write-ai-2b.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('a reply grounded in a review (reviewId)', () => {
  it('only the first name, the rating and the words reach the model (no surname, linked Contact, reply draft, site or id); an empty brief asks for the public reply; one charge', () =>
    check('a reply to a review reads only the first name, the rating and the words; an empty brief asks for the public reply; one draft is one charge'), T);
  it("another Sub-account's (Birch) and another Account's (Juniper) reviewId is not_found for every action, no model call, nothing charged", () =>
    check("another Sub-account's and another Account's review is not_found, with no model call and nothing charged"), T);
  it('a Role without view in Reputation is forbidden, an App with no Reputation right is refused; both still draft without a review', () =>
    check('a Role without view in Reputation, and an App without its right, are refused a draft grounded in a review, and still draft without one'), T);
  it("an empty Wallet refuses in the Wallet's words, no model call, nothing charged", () => check("an empty Wallet refuses a reply to a review in the Wallet's words, with no model call"), T);
  it("the review reply's box sends the review by reference, and the model is given the first name, the rating and the words", () =>
    check("the review reply's box asks by the review: the draft is grounded in the reviewer's first name, the rating and the words"), T);
  it('a review written as an instruction, with a line beginning "Business:", stays inside the block on one line', () => check('a review written as an instruction stays inside the block, its lines joined'), T);
  it("a review's words or reviewer's name holding a spaced or nested </review> cannot close the block", () => check("a review's words or its reviewer's name cannot close the block they are quoted in"), T);
  it('a reviewer named by their email address: the address never reaches the model', () => check('a reviewer named by their email address: the address does not reach the model'), T);
});

describe('a course lesson', () => {
  it("Insert into a lesson's text the person has not been in puts the answer after the words, a blank line between", () =>
    check("a lesson's text: Insert puts the answer after the lesson's words when the person has not been in the text"), T);
  it('a hostile answer goes in with Replace and is saved exactly, as text; nothing runs', () => check("a lesson's text: a hostile answer goes in and is saved exactly, as text, with Replace"), T);
});

describe('a help article', () => {
  it('a hostile answer goes in as words, no element made, saved escaped; Insert keeps the words and the picture', () =>
    check('a help article: a hostile answer goes in as text and is saved escaped; Insert keeps the words and the picture'), T);
  it("a rewrite put in with Replace keeps the article's picture", () => check("a help article: a rewrite put in with Replace keeps the article's picture"), T);
});

describe('a document template', () => {
  it('a rewrite put in with Replace keeps the signature field, page break, sold items and totals in their places, and the save keeps them', () =>
    check('a document template: a rewrite put in with Replace keeps its signature field, page break, sold items and totals'), T);
  it('Insert into a sheet the person has not been in puts the answer after its words', () => check('a document template: Insert puts the answer after the sheet when the person has not been in it'), T);
});

describe("a blog post's body", () => {
  it('a rewrite put in with Replace keeps the picture and the button; a hostile answer is saved as a text block\'s words', () =>
    check("a blog post's body: a rewrite put in with Replace keeps the picture and the button; a hostile answer is saved as words"), T);
});
