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

const check = (name: string) => attackCheck('inbox-sla.ts', name, { h, expect: acceptanceExpect });

describe('sla-policies', () => {
  it('keep due soon, per-Channel targets, countAutomation and countAi; refuse a due soon at or after any overdue target; undo restores them', async () => {
    await check('the SLA policy keeps due soon, per-Channel targets and what counts, refuses a late due soon, and undoes');
  }, 300_000);

  it('regression: with due soon and no overdue target, the mark and the due-soon filter agree', async () => {
    await check('with due soon and no overdue target, the mark and the filter agree');
  }, 300_000);
});

describe('waitingSince and the sla mark', () => {
  it('move with the clock (within, due soon, overdue); a reply stops them, a comment never does (REST and MCP)', async () => {
    await check('waitingSince and the mark move with the clock; a reply stops them and a comment never does');
  }, 300_000);

  it('a per-Channel target wins over the common one', async () => {
    await check('a per-Channel target wins over the common one');
  }, 300_000);

  it("a reply scheduled or cancelled, and a private mailbox's synced mail, stop nothing", async () => {
    await check('a reply scheduled, cancelled or blocked, and private synced mail, stop nothing');
  }, 300_000);

  it("a workflow's text counts only with countAutomation, a Live AI agent's reply only with countAi", async () => {
    await check("a workflow's reply counts only with countAutomation, a Live AI agent's only with countAi");
  }, 300_000);

  it("the chat widget's away message stops no clock, and lastDirection keeps the chat waiting", async () => {
    await check("the chat widget's away message answers nothing");
  }, 300_000);
});

describe('the sla filter and the waiting sort', () => {
  it('waiting, due-soon and overdue list what the marks say, in saved views too, with their unread counts', async () => {
    await check('the sla filter and a saved view list what the marks say');
  }, 300_000);

  it('sort waiting: the longest waiting first, then the rest newest first, each once over pages, an assigned-only Role seeing nothing extra', async () => {
    await check('sort waiting puts the longest waiting first, then the rest newest first, each once');
  }, 300_000);
});

describe('conversations.response-report', () => {
  it('counts waits, answers, breaches, median and average, by responder, Channel and day, spam left out, for what the caller sees (REST, MCP, assigned-only Role)', async () => {
    await check('the response report counts waits, answers and breaches for what the caller sees');
  }, 300_000);

  it("leaves out a private mailbox's synced mail", async () => {
    await check("the response report leaves out a private mailbox's synced mail");
  }, 300_000);

  it("judges a voicemail in a text thread by the SMS target, in the inbox and the report alike", async () => {
    await check('a voicemail is judged by the same target in the inbox and the report');
  }, 300_000);
});
