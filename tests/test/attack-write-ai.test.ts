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

const check = (name: string) => attackCheck('write-ai.ts', name, { h, expect: acceptanceExpect });
const T = 300_000;

describe('a reply grounded in its conversation', () => {
  it('who said what in one block, an empty brief asks for the next reply, a brief, tone and length go with it, a summary reads it; one draft is one charge', () =>
    check('a reply is grounded in its conversation: who said what in one block, an empty brief asks for the next reply, charged once'), T);
  it('only the last 30 messages are read, oldest first', () => check('only the last 30 messages are read'), T);
  it('a length reaches the model for a draft and not for a spelling fix; an unknown length and an empty brief with no conversation are invalid_input', () =>
    check('a length reaches the model for a draft and not for a spelling fix, and one it does not know is invalid_input'), T);
});

describe('isolation', () => {
  it("another Sub-account's (Birch) and another Account's (Juniper) conversationId is not_found for every action, no model call, nothing charged or held", () =>
    check("another Sub-account's and another Account's conversation is not_found, with no model call and nothing charged"), T);
  it('a Role without view in Conversations is forbidden a grounded draft, summary and rewrite, and still drafts without a conversation', () =>
    check('a Role without view in Conversations is forbidden a draft grounded in a conversation, and still drafts without one'), T);
  it('an App without the AI scope is refused naming it; one with the AI scope and no Conversations right reads no conversation', () =>
    check('an App without the AI scope is refused, and one with it but no Conversations right reads no conversation'), T);
  it('under "assigned to me only" a conversation the User cannot open is not_found, and one of a Contact they own is read', () =>
    check('under "assigned to me only" a conversation the User cannot open is not read, and one they can is'), T);
  it("the Contact in the trash: the reply box's ask (conversationId with recordId) is refused only when the conversation itself is", () =>
    check("the Contact in the trash: the reply box's ask is refused only when the conversation itself is"), T);
});

describe('what reaches the model', () => {
  it('no internal comment', () => check('no internal comment reaches the model'), T);
  it('no phone, email or id, in a text and an email conversation, asked with the Contact as the reply box asks', () =>
    check('no phone, email or id reaches the model, asked as the reply box asks (with the Contact)'), T);
  it("no attachment's file name", () => check("no attachment's file name reaches the model"), T);
  it("no other conversation's words: another Contact's, and the same Contact's other conversation", () => check("no other conversation's words reach the model"), T);
  it('a message written as an instruction arrives as the Contact\'s words inside the block, never in the instructions or outside it', () =>
    check('a message written as an instruction stays inside the block, never in the instructions'), T);
  it('a message holding </conversation>, in either case, or an opening tag cannot close or open the block', () => check('a message cannot close the block it is quoted in, with the closing tag as written'), T);
  it('regression: a message whose closing tag is spaced, split over lines or nested closes the block, and its next words arrive outside the material', () =>
    check('a message cannot close the block it is quoted in, with the closing tag spaced, split over lines or nested'), T);
  it('regression: a Contact\'s message with a line beginning "Business:" is given to the model as a line the Business said', () => check('a message cannot write a line as the Business'), T);
});

describe('what the Business has said', () => {
  it('regression: a text scheduled for later is given to the model as a line the Business already said', () => check('a text scheduled for later is not given to the model as something the Business said'), T);
  it('regression: a scheduled text that was cancelled is given to the model as a line the Business said', () =>
    check('a scheduled text that was cancelled is not given to the model as something the Business said'), T);
  it('regression: a text blocked before it left (the Contact opted out) is given to the model as a line the Business said', () =>
    check('a text blocked before it left (the Contact opted out) is not given to the model as something the Business said'), T);
});

describe('an empty brief at the tool, over REST and MCP', () => {
  it('an empty, missing or blank brief with a conversation asks the model for the next reply, with the conversation', () =>
    check('over REST and MCP, an empty, missing or blank brief with a conversation asks for the next reply in it'), T);
  it('regression: with nothing said in the conversation, an empty or missing brief is refused as invalid_input on brief over REST and MCP, with no model call and nothing charged', () =>
    check('with nothing said in the conversation, an empty brief is refused as having nothing to write from, over REST and MCP, with no model call'), T);
  it('with nothing said in the conversation, a blank or missing brief (or one of new lines), with only a scheduled text or a cancelled one and a comment, is refused exactly as an empty one, with no model call or charge', () =>
    check('with nothing said in the conversation, a blank or missing brief is refused as an empty one is, naming the brief, with no model call or charge'), T);
  it('with nothing said in the conversation, a brief drafts normally over REST and MCP: the brief reaches the model, told nothing has been said, none of the scheduled text, one charge each', () =>
    check('with nothing said in the conversation, a brief drafts normally over REST and MCP: one model call each, the brief and none of the scheduled text, one charge each'), T);
  it('with nothing said in the conversation, REST and MCP answer the same call alike: the same code, field and message for a brief that holds nothing, the same draft for a brief', () =>
    check('with nothing said in the conversation, REST and MCP answer the same call alike: the same refusal for a brief that holds nothing, the same draft for a brief'), T);
});

describe('charging', () => {
  it("an empty Wallet refuses the draft in the Wallet's words, no model call, nothing charged", () => check("an empty Wallet refuses the draft in the Wallet's words, with no model call"), T);
});
