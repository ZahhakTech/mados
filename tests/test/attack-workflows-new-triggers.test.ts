// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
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
let tests = 0;
beforeEach(() => {
  if (h) h.currentStep = `attack-workflows-new-triggers.${++tests}`;
});

const SLOW = 600_000;
const check = (name: string) => attackCheck('workflows-new-triggers.ts', name, { h, expect: acceptanceExpect });

describe('each new trigger starts, on the right Contact', () => {
  it("task.added enrols the Contact the Task is about once, handed the Task's id and never its title", () => check("task.added enrols the Contact the Task is about once, handed the Task's id and never its title"), SLOW);

  it("regression: a Task about Ada and Bob enrols Bob as well as Ada", () => check("a Task about Ada and Bob enrols Bob as well as Ada"), SLOW);

  it("payment.received enrols the paying Contact with the payment's id and amount; invoice.payment-failed enrols the card's Contact without the Needs attention words", () => check("payment.received enrols the paying Contact with the payment's id and amount; invoice.payment-failed enrols the card's Contact without the Needs attention words"), SLOW);

  it("subscription.changed: a move starts 'moved' once and its old subscription's end never starts 'ended'; a cancel at the period's end starts 'ended'", () => check("subscription.changed: a move starts 'moved' once and its old subscription's end never starts 'ended'; a cancel at the period's end starts 'ended'"), SLOW);

  it("subscription.changed 'recovered': a past-due subscription paid on a retry enrols its Contact", () => check("subscription.changed 'recovered': a past-due subscription paid on a retry enrols its Contact"), SLOW);

  it("email.event: delivered, bounced and complained enrol the email's Contact; permanentOnly takes no temporary bounce; a report sent twice enrols once; no address is handed", () => check("email.event: delivered, bounced and complained enrol the email's Contact; permanentOnly takes no temporary bounce; a report sent twice enrols once; no address is handed"), SLOW);

  it('Client portal triggers: a new Member, her sign-in, a lesson, a group comment, a certificate, an Offer removed and her removal each enrol her once', () => check('Client portal triggers: a new Member, her sign-in, a lesson, a group comment, a certificate, an Offer removed and her removal each enrol her once'), SLOW);

  it("affiliate triggers: a referral enrols the referred Contact; a sale enrols the affiliate's own Contact, never the customer", () => check("affiliate triggers: a referral enrols the referred Contact; a sale enrols the affiliate's own Contact, never the customer"), SLOW);
});

describe('a replayed event enrols once', () => {
  it('a payment event the relay hands again enrols once', () => check('a payment event the relay hands again enrols once'), SLOW);

  it('a bounce event the relay hands again enrols once', () => check('a bounce event the relay hands again enrols once'), SLOW);

  it("a commission's replay, its payout and a refunded sale's reversal start no second sale; each new sale starts one", () => check("a commission's replay, its payout and a refunded sale's reversal start no second sale; each new sale starts one"), SLOW);
});

describe('noise starts nothing', () => {
  it("a test email's bounce starts nothing", () => check("a test email's bounce starts nothing"), SLOW);

  it("a staff comment and a Member's comment on a lesson start nothing; her comment in the group does", () => check("a staff comment and a Member's comment on a lesson start nothing; her comment in the group does"), SLOW);
});

describe("another Sub-account's events enrol nobody here", () => {
  it("Birch's Task, payment, group comment and commission enrol nobody in Acme's workflows", () => check("Birch's Task, payment, group comment and commission enrol nobody in Acme's workflows"), SLOW);
});

describe("a trigger option naming another Sub-account's object is refused at publish", () => {
  it("Birch's course, Offer, group and certificate template", () => check("Birch's course, Offer, group and certificate template"), SLOW);

  it("regression: Birch's affiliate campaign on affiliate.sale and affiliate.referral is refused at publish", () => check("Birch's affiliate campaign on affiliate.sale and affiliate.referral is refused at publish"), SLOW);

  it("regression: certificate.issued naming Acme's own certificate template publishes", () => check("certificate.issued naming Acme's own certificate template publishes"), SLOW);
});

describe('only ids and amounts reach the workflow', () => {
  it("a publisher whose Role hides email: the bounce and the Task hand their ids, never the address or the Task's title, to the workflow or a reader", () => check("a publisher whose Role hides email: the bounce and the Task hand their ids, never the address or the Task's title, to the workflow or a reader"), SLOW);
});
