// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks, AttackContext } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { ADMIN, BIRCH_ADMIN, cast, poll, rest, withRole } from '../_support/steps.ts';
import { usd } from '../_support/money.ts';
import { KIM, USER, addTag, chain, draft, enrolled, enrollment, enrollmentsOf, get, key, live, note, role, trigger, type As } from '../_support/workflows.ts';
import { allEnrollments, quiet, triggerText } from '../workflows/helpers-triggers.ts';
import * as Pay from '../_support/payments.ts';
import { mailTo, sender, sent } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { community, course, lessonsOf, member, named, offer } from '../_support/memberships.ts';
import { affiliate, commissionsWhen, oneTime, pays, person, program, referred, waitingPasses } from '../marketing/affiliates-support.ts';

let h: Harness;
let ex: Expect;
const run =
  (fn: () => Promise<void>) =>
  async (ctx: AttackContext): Promise<void> => {
    h = ctx.h;
    ex = ctx.expect;
    await fn();
  };

const BIRCH: As = { who: BIRCH_ADMIN, subAccount: 'Birch' };
const AGAIN = { reentry: true };

async function act<T = Record<string, unknown>>(who: string, subAccount: string, tool: string, input: Record<string, unknown>, what: string): Promise<T> {
  const out = await rest(h, who, subAccount).call(tool, input);
  if (!out.ok) throw new Error(`${what}: ${JSON.stringify(out.error)}`);
  return out.data as T;
}

async function listen(name: string, kind: string, options: Record<string, unknown> = {}, settings: Record<string, unknown> = {}, as: As = {}) {
  return live(h, ex, name, chain([trigger(kind, options)], [addTag(`entered ${key('m')}`)], settings), as);
}

async function starts(wf: { id: string }, recordId: string, as: As = {}): Promise<number> {
  return (await enrollmentsOf(h, ex, wf.id, recordId, as.who ?? USER, as.subAccount === undefined ? 'Acme' : as.subAccount)).length;
}

async function everyStart(wf: { id: string }, as: As = {}): Promise<number> {
  return (await allEnrollments(h, ex, wf.id, as.who ?? USER, as.subAccount === undefined ? 'Acme' : as.subAccount)).length;
}

async function calm(): Promise<void> {
  await h.engine?.settle();
  await quiet(1_500);
  await h.engine?.settle();
}

async function handed(enrollmentId: string): Promise<string> {
  const read = await triggerText(h, ex, enrollmentId, 'the trigger entry');
  const { rows } = await h.pools.admin.query<{ row: string }>('SELECT row_to_json(e)::text AS row FROM workflow_enrollments e WHERE id = $1', [enrollmentId]);
  return `${read} ${rows[0]?.row ?? ''}`.toLowerCase();
}

async function eventIdOf(type: string, contactId: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ event_id: string }>(
    "SELECT event_id FROM outbox_events WHERE event_type = $1 AND (data->>'contactId' = $2 OR data->>'affiliateContactId' = $2) ORDER BY created_at DESC LIMIT 1",
    [type, contactId],
  );
  const id = rows[0]?.event_id;
  if (!id) throw new Error(`no ${type} event names ${contactId}`);
  return id;
}

async function publishRefused(name: string, kind: string, option: string, value: string): Promise<void> {
  const spec = trigger(kind, { [option]: value });
  const wf = await draft(h, ex, name, chain([spec], [addTag(`entered ${key('m')}`)]));
  const out = await rest(h, USER).call('workflows.publish', { id: wf.id });
  ex.ok(!out.ok && out.error.code === 'invalid_input', `${kind} naming another Sub-account's ${option} is refused at publish: ${JSON.stringify(out).slice(0, 400)}`);
  ex.ok(!out.ok && JSON.stringify(out.error).includes(option), `the refusal names the trigger's ${option}: ${JSON.stringify(out).slice(0, 400)}`);
  ex.equal((await get(h, ex, wf.id)).liveVersion, null, `${kind}: no version is made`);
}

async function by<T = Record<string, unknown>>(d: Driver, tool: string, input: Record<string, unknown>, what: string): Promise<T> {
  const out = await d.call(tool, input);
  if (!out.ok) throw new Error(`${what}: ${JSON.stringify(out.error)}`);
  return out.data as T;
}

function channelOf(group: { channels?: readonly { id: string }[] }): string {
  const id = group.channels?.[0]?.id;
  if (!id) throw new Error('the group has no channel');
  return id;
}

export default {
  ["task.added enrols the Contact the Task is about once, handed the Task's id and never its title"]: run(async () => {
    const title = `Call back about the crown fitting ${key('t')}`;
    const wf = await live(h, ex, 'New task follow-up', chain([trigger('task.added')], [note('About task {{trigger.taskId}} {{trigger.title}}'), addTag(`entered ${key('m')}`)]));
    const ada = await cast(h, ex, 'Ada Lovelace');
    const task = await act<{ id: string }>(USER, 'Acme', 'tasks.create', { title, recordIds: [ada.id] }, 'adding a Task about Ada');
    const e = await enrolled(h, ex, wf.id, ada.id, 'Ada enrolled by the Task about her');
    await calm();
    ex.equal(await starts(wf, ada.id), 1, 'Ada is enrolled once');
    const text = await handed(e.id);
    ex.ok(text.includes(task.id.toLowerCase()), `the Task's id is handed: ${text.slice(0, 600)}`);
    ex.ok(!text.includes('crown fitting'), `the Task's title never reaches the workflow: ${text.slice(0, 600)}`);
  }),

  ["a Task about Ada and Bob enrols Bob as well as Ada"]: run(async () => {
    const wf = await listen('New task follow-up', 'task.added');
    const ada = await cast(h, ex, 'Ada Lovelace');
    const bob = await cast(h, ex, 'Bob');
    await act(USER, 'Acme', 'tasks.create', { title: 'Book the hygiene visits', recordIds: [ada.id, bob.id] }, 'adding a Task about Ada and Bob');
    await enrolled(h, ex, wf.id, ada.id, 'Ada enrolled by the Task about her');
    await calm();
    ex.equal(await starts(wf, ada.id), 1, 'Ada is enrolled once');
    ex.equal(await starts(wf, bob.id), 1, 'Bob, whom the Task is about too, is enrolled once');
  }),

  ["payment.received enrols the paying Contact with the payment's id and amount; invoice.payment-failed enrols the card's Contact without the Needs attention words"]: run(async () => {
    const received = await listen('Payment thank-you', 'payment.received');
    const failed = await listen('Card declined follow-up', 'invoice.payment-failed');
    const paid = await Pay.paidInvoice(h, ex);
    const e = await enrolled(h, ex, received.id, paid.contactId, 'Ada enrolled by her payment');
    const text = await handed(e.id);
    ex.ok(text.includes(paid.payment.id.toLowerCase()), `the payment's id is handed: ${text.slice(0, 600)}`);
    const bob = await cast(h, ex, 'Bob');
    const card = await Pay.savedCard(h, ex, bob.id);
    const bank = Pay.bankOf(h, bob.id);
    try {
      bank.decline(5);
      await Pay.weeklySchedule(h, ex, bob.id, { paymentMethodId: card.id });
      await Pay.passDays(h, 2);
      const f = await enrolled(h, ex, failed.id, bob.id, "Bob enrolled once his invoice's automatic payment is refused");
      const t = await handed(f.id);
      ex.ok(!t.includes('declined'), `no Needs attention words reach the workflow: ${t.slice(0, 600)}`);
      ex.equal(await starts(received, bob.id), 0, 'a refused payment is no payment received');
    } finally {
      bank.restore();
    }
  }),

  ["subscription.changed: a move starts 'moved' once and its old subscription's end never starts 'ended'; a cancel at the period's end starts 'ended'"]: run(async () => {
    const ended = await listen('Subscription ended', 'subscription.changed', { change: 'ended' }, AGAIN);
    const moved = await listen('Subscription moved', 'subscription.changed', { change: 'moved' }, AGAIN);
    const [, second] = await Pay.twoReady(h, ex);
    const { subscription: sub, contactId } = await Pay.subscription(h, ex);
    const m = await act<{ cardUrl: string }>(ADMIN, 'Acme', 'payments.subscriptions.move', { id: sub.id, toPaymentAccountId: second.id }, "moving Ada's subscription to the second account");
    await Pay.addCardOnPage(h, ex, m.cardUrl, 'Ada adds her card through the link');
    await enrolled(h, ex, moved.id, contactId, "Ada enrolled in 'Subscription moved'");
    await Pay.passPeriodEnd(h, ex, sub.id);
    await Pay.statusBecomes(h, ex, sub.id, 'cancelled', "the old subscription ends at its period's end");
    await calm();
    ex.equal(await starts(moved, contactId), 1, 'the move starts its workflow once');
    ex.equal(await starts(ended, contactId), 0, "the moved subscription's end starts no 'Subscription ended'");
    const bob = await Pay.subscription(h, ex, 'Bob');
    await act(ADMIN, 'Acme', 'payments.subscriptions.cancel', { id: bob.subscription.id, at: 'period-end' }, "cancelling Bob's subscription at its period's end");
    await Pay.passPeriodEnd(h, ex, bob.subscription.id);
    await enrolled(h, ex, ended.id, bob.contactId, "Bob enrolled in 'Subscription ended' once his period ends");
  }),

  ["subscription.changed 'recovered': a past-due subscription paid on a retry enrols its Contact"]: run(async () => {
    const recovered = await listen('Subscription recovered', 'subscription.changed', { change: 'recovered' });
    const { subscription: sub, contactId } = await Pay.subscription(h, ex, 'Cy');
    const bank = Pay.bankOf(h, contactId);
    try {
      bank.decline(1);
      await Pay.passPeriodEnd(h, ex, sub.id);
      await Pay.statusBecomes(h, ex, sub.id, 'past-due', 'the declined renewal leaves it past due');
      bank.restore();
      await act(ADMIN, 'Acme', 'payments.subscriptions.retry', { id: sub.id }, 'charging it again by hand');
      await enrolled(h, ex, recovered.id, contactId, "Cy enrolled in 'Subscription recovered'");
    } finally {
      bank.restore();
    }
  }),

  ["email.event: delivered, bounced and complained enrol the email's Contact; permanentOnly takes no temporary bounce; a report sent twice enrols once; no address is handed"]: run(async () => {
    const delivered = await listen('Email delivered', 'email.event', { event: 'delivered' }, AGAIN);
    const bounced = await listen('Email bounced', 'email.event', { event: 'bounced' }, AGAIN);
    const hard = await listen('Hard bounce', 'email.event', { event: 'bounced', permanentOnly: true }, AGAIN);
    const spam = await listen('Marked as spam', 'email.event', { event: 'complained' }, AGAIN);
    const adaAddress = `ada.${key('e')}@example.com`;
    const ada = await cast(h, ex, 'Ada Lovelace', { email: adaAddress });
    const first = await sent(h, ex, ada.id, adaAddress);
    await fake(h, 'email').report(first.providerId, 'delivered');
    const d = await enrolled(h, ex, delivered.id, ada.id, 'Ada enrolled once her email is delivered');
    await fake(h, 'email').report(first.providerId, 'bounced', { bounce: 'temporary', times: 2 });
    const b = await enrolled(h, ex, bounced.id, ada.id, 'Ada enrolled by the temporary bounce');
    await calm();
    ex.equal(await starts(bounced, ada.id), 1, 'the bounce reported twice enrols her once');
    ex.equal(await starts(hard, ada.id), 0, 'permanentOnly takes no temporary bounce');

    const bobAddress = `bob.${key('e')}@example.com`;
    const bob = await cast(h, ex, 'Bob', { email: bobAddress });
    const second = await sent(h, ex, bob.id, bobAddress);
    await fake(h, 'email').report(second.providerId, 'bounced', { bounce: 'mailbox-does-not-exist' });
    const hb = await enrolled(h, ex, hard.id, bob.id, "Bob enrolled in 'Hard bounce' by the permanent bounce");
    await enrolled(h, ex, bounced.id, bob.id, "Bob enrolled in 'Email bounced' too");

    const cyAddress = `cy.${key('e')}@example.com`;
    const cy = await cast(h, ex, 'Cy', { email: cyAddress });
    const third = await sent(h, ex, cy.id, cyAddress);
    await fake(h, 'email').report(third.providerId, 'complained');
    const c = await enrolled(h, ex, spam.id, cy.id, "Cy enrolled in 'Marked as spam'");
    await calm();
    ex.equal(await starts(spam, ada.id) + (await starts(spam, bob.id)), 0, 'a delivery or a bounce is no complaint');
    for (const [e, address, emailId] of [[d, adaAddress, first.id], [b, adaAddress, first.id], [hb, bobAddress, second.id], [c, cyAddress, third.id]] as const) {
      const text = await handed(e.id);
      ex.ok(text.includes(emailId.toLowerCase()), `the email's id is handed: ${text.slice(0, 600)}`);
      ex.ok(!text.includes(address.toLowerCase()), `the address never reaches the workflow: ${text.slice(0, 600)}`);
    }
  }),

  ['Client portal triggers: a new Member, her sign-in, a lesson, a group comment, a certificate, an Offer removed and her removal each enrol her once']: run(async () => {
    const basics = await course(h, ex, named('Pilates basics'), ['Welcome', 'Core']);
    const pass = await offer(h, ex, named('Studio pass'), [{ kind: 'course', id: basics.id }]);
    const studio = await community(h, ex, 'Studio', { joinPolicy: 'open' });
    const template = await act<{ id: string }>(USER, 'Acme', 'memberships.certificates.templates.update', { name: named('Completion'), title: 'Certificate of completion', body: 'Awarded for completing Pilates basics.' }, 'the certificate template');
    const added = await listen(named('Welcome aboard'), 'member.added');
    const signedIn = await listen(named('Signed in'), 'portal.signed-in');
    const lesson = await listen(named('Lesson done'), 'lesson.completed', { courseId: basics.id });
    const commented = await listen(named('Group comment'), 'group.comment-created', { groupId: studio.id });
    const certified = await listen(named('Certificate issued'), 'certificate.issued');
    const removedOffer = await listen(named('Pass removed'), 'offer.removed', { offerId: pass.id });
    const removed = await listen(named('Member removed'), 'member.removed');

    const ada = await member(h, ex, 'Ada Lovelace', { offers: [pass.id] });
    const id = ada.contact.id;
    await enrolled(h, ex, added.id, id, "Ada enrolled in 'Welcome aboard' as she becomes a Member");
    await enrolled(h, ex, signedIn.id, id, 'Ada enrolled once she signs in');
    const [first] = lessonsOf(basics);
    if (!first) throw new Error('the course has no lesson');
    await by(ada.d, 'memberships.progress.update', { lessonId: first.id, completed: true }, `Ada completing '${first.name}'`);
    await enrolled(h, ex, lesson.id, id, "Ada enrolled in 'Lesson done'");
    await by(ada.d, 'memberships.communities.join', { id: studio.id }, "Ada joining 'Studio'");
    const post = await act<{ id: string }>(USER, 'Acme', 'memberships.posts.create', { channelId: channelOf(studio), body: 'Share your first week in the studio' }, "Sam's post in 'Studio'");
    await by(ada.d, 'memberships.comments.create', { postId: post.id, body: 'Loving the morning classes', acceptTerms: true }, "Ada's comment on Sam's post");
    await enrolled(h, ex, commented.id, id, "Ada enrolled in 'Group comment'");
    await act(USER, 'Acme', 'memberships.certificates.issue', { templateId: template.id, contactIds: [id] }, 'issuing Ada her certificate');
    await enrolled(h, ex, certified.id, id, "Ada enrolled in 'Certificate issued'");
    await act(USER, 'Acme', 'memberships.entitlements.revoke', { offerId: pass.id, contactIds: [id] }, "revoking Ada's Studio pass");
    await enrolled(h, ex, removedOffer.id, id, "Ada enrolled in 'Pass removed'");
    await act(ADMIN, 'Acme', 'memberships.members.remove', { contactIds: [id] }, 'removing Ada from the portal');
    await enrolled(h, ex, removed.id, id, "Ada enrolled in 'Member removed'");
    await calm();
    const counts = await Promise.all([added, signedIn, lesson, commented, certified, removedOffer, removed].map((wf) => starts(wf, id)));
    ex.equal(counts, [1, 1, 1, 1, 1, 1, 1], 'each workflow enrolled her once');
  }),

  ["affiliate triggers: a referral enrols the referred Contact; a sale enrols the affiliate's own Contact, never the customer"]: run(async () => {
    const { program: partners } = await program(h, ex);
    const sale = await listen('Affiliate sale', 'affiliate.sale', { programId: partners.id }, AGAIN);
    const referral = await listen('New referral', 'affiliate.referral', { programId: partners.id }, AGAIN);
    const rosa = await affiliate(h, ex, partners.id, 'Rosa');
    const marco = await person(h, ex, 'Marco');
    await referred(h, ex, rosa.affiliate, marco.id);
    await enrolled(h, ex, referral.id, marco.id, 'Marco enrolled as Rosa refers him');
    await act(USER, 'Acme', 'affiliates.sales.add', { affiliateId: rosa.affiliate.id, contactId: marco.id, amount: usd(100) }, "recording Marco's sale for Rosa");
    const e = await enrolled(h, ex, sale.id, rosa.contact.id, "Rosa enrolled in 'Affiliate sale'");
    await calm();
    ex.equal(await starts(sale, marco.id), 0, 'the customer is not enrolled by the sale');
    ex.equal(await starts(referral, rosa.contact.id), 0, 'the affiliate is not enrolled by the referral');
    const text = await handed(e.id);
    ex.ok(text.includes(marco.id.toLowerCase()), `the customer's id is handed: ${text.slice(0, 600)}`);
    ex.ok(marco.email === null || !text.includes(marco.email.toLowerCase()), `the customer's address never reaches the workflow: ${text.slice(0, 600)}`);
  }),

  ['a payment event the relay hands again enrols once']: run(async () => {
    const wf = await listen('Payment thank-you', 'payment.received', {}, AGAIN);
    const engine = h.engine;
    if (!engine) throw new Error('the harness runs no engine');
    const mark = await engine.relay.mark();
    const paid = await Pay.paidInvoice(h, ex, 'Bob');
    await enrolled(h, ex, wf.id, paid.contactId, 'Bob enrolled by his payment');
    const eventId = await eventIdOf('payments.payment.succeeded', paid.contactId);
    await engine.relay.rewind(mark);
    ex.ok(engine.relay.deliveries(eventId) >= 2, `the relay handed the payment event again (${engine.relay.deliveries(eventId)} times)`);
    await calm();
    ex.equal(await starts(wf, paid.contactId), 1, 'Bob is enrolled once');
  }),

  ['a bounce event the relay hands again enrols once']: run(async () => {
    const wf = await listen('Email bounced', 'email.event', { event: 'bounced' }, AGAIN);
    const engine = h.engine;
    if (!engine) throw new Error('the harness runs no engine');
    const address = `bob.${key('e')}@example.com`;
    const bob = await cast(h, ex, 'Bob', { email: address });
    const mail = await sent(h, ex, bob.id, address);
    const mark = await engine.relay.mark();
    await fake(h, 'email').report(mail.providerId, 'bounced', { bounce: 'mailbox-does-not-exist' });
    await enrolled(h, ex, wf.id, bob.id, 'Bob enrolled by the bounce');
    const eventId = await eventIdOf('email-events.recorded', bob.id);
    await engine.relay.rewind(mark);
    ex.ok(engine.relay.deliveries(eventId) >= 2, `the relay handed the bounce again (${engine.relay.deliveries(eventId)} times)`);
    await calm();
    ex.equal(await starts(wf, bob.id), 1, 'Bob is enrolled once');
  }),

  ["a commission's replay, its payout and a refunded sale's reversal start no second sale; each new sale starts one"]: run(async () => {
    const engine = h.engine;
    if (!engine) throw new Error('the harness runs no engine');
    const { program: partners, product } = await program(h, ex);
    const sale = await listen('Affiliate sale', 'affiliate.sale', {}, AGAIN);
    const rosa = await affiliate(h, ex, partners.id, 'Rosa');
    const mark = await engine.relay.mark();
    await act(USER, 'Acme', 'affiliates.sales.add', { affiliateId: rosa.affiliate.id, amount: usd(200) }, 'recording a sale for Rosa by hand');
    await enrolled(h, ex, sale.id, rosa.contact.id, "Rosa enrolled in 'Affiliate sale'");
    const eventId = await eventIdOf('affiliates.commission.saved', rosa.contact.id);
    await engine.relay.rewind(mark);
    ex.ok(engine.relay.deliveries(eventId) >= 2, `the relay handed the commission again (${engine.relay.deliveries(eventId)} times)`);
    await calm();
    ex.equal(await starts(sale, rosa.contact.id), 1, 'the replayed commission enrols Rosa once');

    await waitingPasses(h);
    await act(ADMIN, 'Acme', 'affiliate-payouts.record', { affiliateId: rosa.affiliate.id, note: 'Paid by bank transfer' }, 'paying Rosa out by hand');
    await commissionsWhen(h, ex, rosa.affiliate.id, (c) => c.some((x) => x.status === 'paid'), 'the commission paid');
    await calm();
    ex.equal(await starts(sale, rosa.contact.id), 1, 'the payout starts no new sale');

    const marco = await person(h, ex, 'Marco');
    await referred(h, ex, rosa.affiliate, marco.id);
    const payment = await pays(h, ex, marco.id, oneTime(product).id);
    await poll(async () => ((await starts(sale, rosa.contact.id)) === 2 ? true : null), "Rosa enrolled again by Marco's payment", 30_000);
    await act(ADMIN, 'Acme', 'payments.refunds.create', { paymentId: payment.id, reason: 'requested_by_customer' }, "refunding Marco's payment");
    await commissionsWhen(h, ex, rosa.affiliate.id, (c) => c.some((x) => x.status === 'reversed'), "the commission on Marco's payment reversed");
    await calm();
    ex.equal(await starts(sale, rosa.contact.id), 2, 'the reversal starts no new sale');
  }),

  ["a test email's bounce starts nothing"]: run(async () => {
    const wf = await listen('Email bounced', 'email.event', { event: 'bounced' }, AGAIN);
    await sender(h, ex);
    const address = `ada.${key('e')}@example.com`;
    const ada = await cast(h, ex, 'Ada Lovelace', { email: address });
    const template = await act<{ id: string }>(ADMIN, 'Acme', 'email-templates.create', { name: named('Spring cleaning offer'), subject: 'Spring cleaning at Bayside Dental', document: [{ type: 'text', props: { text: 'Book your spring cleaning.' } }] }, 'the template');
    const mark = fake(h, 'email').sent.length;
    await act(ADMIN, 'Acme', 'email-templates.send-test', { id: template.id, to: [address], contactId: ada.id }, "a test of the template to Ada's address");
    const captured = await poll(() => Promise.resolve(mailTo(h, mark, address)[0] ?? null), 'the test email at the fake provider', 30_000);
    await fake(h, 'email').report(captured.id, 'bounced', { bounce: 'mailbox-does-not-exist' });
    await calm();
    ex.equal(await everyStart(wf), 0, "the test email's bounce enrols nobody");
  }),

  ["a staff comment and a Member's comment on a lesson start nothing; her comment in the group does"]: run(async () => {
    const basics = await course(h, ex, named('Pilates basics'), ['Welcome']);
    const pass = await offer(h, ex, named('Studio pass'), [{ kind: 'course', id: basics.id }]);
    const studio = await community(h, ex, 'Studio', { joinPolicy: 'open' });
    const wf = await listen(named('Group comment'), 'group.comment-created', {}, AGAIN);
    const bob = await member(h, ex, 'Bob', { offers: [pass.id] });
    await by(bob.d, 'memberships.communities.join', { id: studio.id }, "Bob joining 'Studio'");
    const post = await act<{ id: string }>(USER, 'Acme', 'memberships.posts.create', { channelId: channelOf(studio), body: 'Who is coming to the Saturday class?' }, "Sam's post");
    await act(USER, 'Acme', 'memberships.comments.create', { postId: post.id, body: 'We start at nine sharp.' }, "Sam's own comment on it");
    const [lesson] = lessonsOf(basics);
    if (!lesson) throw new Error('the course has no lesson');
    await by(bob.d, 'memberships.comments.create', { lessonId: lesson.id, body: 'Is a mat provided?' }, "Bob's comment on the lesson");
    await calm();
    ex.equal(await everyStart(wf), 0, 'neither the staff comment nor the lesson comment enrols anyone');
    await by(bob.d, 'memberships.comments.create', { postId: post.id, body: 'Count me in.', acceptTerms: true }, "Bob's comment on Sam's post");
    await enrolled(h, ex, wf.id, bob.contact.id, 'Bob enrolled by his comment in the group');
  }),

  ["Birch's Task, payment, group comment and commission enrol nobody in Acme's workflows"]: run(async () => {
    const acme = {
      task: await listen('New task follow-up', 'task.added'),
      payment: await listen('Payment thank-you', 'payment.received'),
      comment: await listen(named('Group comment'), 'group.comment-created'),
      sale: await listen('Affiliate sale', 'affiliate.sale'),
    };
    const birch = {
      task: await listen('New task follow-up', 'task.added', {}, {}, BIRCH),
      payment: await listen('Payment thank-you', 'payment.received', {}, {}, BIRCH),
      comment: await listen(named('Group comment'), 'group.comment-created', {}, {}, BIRCH),
      sale: await listen('Affiliate sale', 'affiliate.sale', {}, {}, BIRCH),
    };
    const zyg = await member(h, ex, 'Zygmunt');
    const z = zyg.contact.id;

    await act(BIRCH_ADMIN, 'Birch', 'tasks.create', { title: 'Confirm the implant consult', recordIds: [z] }, "a Task about Zygmunt in Birch");

    const whitening = await Pay.product(h, ex, { subAccount: 'Birch', name: 'Teeth whitening', monthly: null });
    await Pay.paymentAccount(h, ex, 'Birch');
    const invoice = await act<{ id: string }>(BIRCH_ADMIN, 'Birch', 'payments.invoices.create', { contactId: z, lines: [{ priceId: Pay.oneTime(whitening).id, quantity: 1 }] }, "Birch's invoice for Zygmunt");
    await act(BIRCH_ADMIN, 'Birch', 'payments.invoices.record-payment', { id: invoice.id, amount: usd(49), method: 'cash' }, "Zygmunt's cash payment in Birch");

    const lounge = await act<{ id: string; channels: { id: string }[] }>(BIRCH_ADMIN, 'Birch', 'memberships.communities.create', { name: named('Lounge'), joinPolicy: 'open' }, "Birch's group");
    await by(zyg.d, 'memberships.communities.join', { id: lounge.id }, 'Zygmunt joining the Lounge');
    const post = await act<{ id: string }>(BIRCH_ADMIN, 'Birch', 'memberships.posts.create', { channelId: channelOf(lounge), body: 'Welcome to the lounge' }, "Birch's post");
    await by(zyg.d, 'memberships.comments.create', { postId: post.id, body: 'Glad to be here', acceptTerms: true }, "Zygmunt's comment in Birch");

    const product = await Pay.product(h, ex, { subAccount: 'Birch', name: 'Clear aligners', monthly: null });
    const partners = await act<{ id: string }>(BIRCH_ADMIN, 'Birch', 'affiliate-programs.create', { name: named('Referral partners'), productIds: [product.id], commission: { type: 'percent', percent: 10, per: 'sale' }, duration: { kind: 'months', months: 12 }, referralWindowDays: 30 }, "Birch's affiliate campaign");
    const aff = await act<{ id: string }>(BIRCH_ADMIN, 'Birch', 'affiliates.create', { programId: partners.id, contactId: z }, 'Zygmunt as an affiliate in Birch');
    await act(BIRCH_ADMIN, 'Birch', 'affiliates.sales.add', { affiliateId: aff.id, amount: usd(300) }, "a sale for Zygmunt in Birch");

    for (const [name, wf] of Object.entries(birch)) await enrolled(h, ex, wf.id, z, `Zygmunt enrolled in Birch's ${name} workflow`, BIRCH_ADMIN).catch(() => undefined);
    await calm();
    ex.equal(await Promise.all(Object.values(birch).map((wf) => starts(wf, z, BIRCH))), [1, 1, 1, 1], "Birch's own workflows each take Birch's event (the control)");
    ex.equal(await Promise.all(Object.values(acme).map((wf) => everyStart(wf))), [0, 0, 0, 0], "Acme's workflows enrol nobody from Birch's events");
  }),

  ["Birch's course, Offer, group and certificate template"]: run(async () => {
    const yoga = await course(h, ex, named('Yoga basics'), ['Welcome'], { subAccount: 'Birch' });
    const pass = await offer(h, ex, named('Yoga pass'), [{ kind: 'course', id: yoga.id }], {}, { subAccount: 'Birch' });
    const lounge = await act<{ id: string }>(BIRCH_ADMIN, 'Birch', 'memberships.communities.create', { name: named('Lounge') }, "Birch's group");
    const template = await act<{ id: string }>(BIRCH_ADMIN, 'Birch', 'memberships.certificates.templates.update', { name: named('Completion'), title: 'Certificate of completion', body: 'Awarded for completing Yoga basics.' }, "Birch's certificate template");
    await publishRefused('Lesson done', 'lesson.completed', 'courseId', yoga.id);
    await publishRefused('Pass removed', 'offer.removed', 'offerId', pass.id);
    await publishRefused('Group comment', 'group.comment-created', 'groupId', lounge.id);
    await publishRefused('Certificate issued', 'certificate.issued', 'templateId', template.id);
  }),

  ["Birch's affiliate campaign on affiliate.sale and affiliate.referral is refused at publish"]: run(async () => {
    const product = await Pay.product(h, ex, { subAccount: 'Birch', name: 'Clear aligners', monthly: null });
    const partners = await act<{ id: string }>(BIRCH_ADMIN, 'Birch', 'affiliate-programs.create', { name: named('Referral partners'), productIds: [product.id], commission: { type: 'percent', percent: 10, per: 'sale' }, duration: { kind: 'months', months: 12 }, referralWindowDays: 30 }, "Birch's affiliate campaign");
    const answers: string[] = [];
    for (const kind of ['affiliate.sale', 'affiliate.referral']) {
      const wf = await draft(h, ex, named('Partner follow-up'), chain([trigger(kind, { programId: partners.id })], [addTag(`entered ${key('m')}`)]));
      const out = await rest(h, USER).call('workflows.publish', { id: wf.id });
      answers.push(out.ok ? 'published' : out.error.code);
    }
    ex.equal(answers, ['invalid_input', 'invalid_input'], "both publishes are refused at the trigger's programId");
  }),

  ["certificate.issued naming Acme's own certificate template publishes"]: run(async () => {
    const template = await act<{ id: string }>(USER, 'Acme', 'memberships.certificates.templates.update', { name: named('Completion'), title: 'Certificate of completion', body: 'Awarded for completing Pilates basics.' }, "Acme's certificate template");
    const wf = await draft(h, ex, 'Certificate issued', chain([trigger('certificate.issued', { templateId: template.id })], [addTag(`entered ${key('m')}`)]));
    const out = await rest(h, USER).call('workflows.publish', { id: wf.id });
    ex.ok(out.ok, `a trigger on Acme's own certificate template publishes: ${JSON.stringify(out).slice(0, 400)}`);
  }),

  ["a publisher whose Role hides email: the bounce and the Task hand their ids, never the address or the Task's title, to the workflow or a reader"]: run(async () => {
    const address = `bob.${key('e')}@example.com`;
    const title = `Send Bob the whitening quote ${key('t')}`;
    await withRole(h, KIM, role({}, { hiddenFields: ['email'] }), async () => {
      const bounce = await live(h, ex, 'Email bounced', chain([trigger('email.event', { event: 'bounced' })], [note('Bounced: {{trigger.to}} {{trigger.email}} {{contact.email}}'), addTag(`entered ${key('m')}`)]), { who: KIM });
      const task = await live(h, ex, 'New task follow-up', chain([trigger('task.added')], [note('About {{trigger.title}} {{trigger.taskId}}'), addTag(`entered ${key('m')}`)]), { who: KIM });
      const bob = await cast(h, ex, 'Bob', { email: address });
      const mail = await sent(h, ex, bob.id, address);
      await fake(h, 'email').report(mail.providerId, 'bounced', { bounce: 'mailbox-does-not-exist' });
      const made = await act<{ id: string }>(USER, 'Acme', 'tasks.create', { title, recordIds: [bob.id] }, 'a Task about Bob');
      const eb = await enrolled(h, ex, bounce.id, bob.id, 'Bob enrolled by his bounce');
      const et = await enrolled(h, ex, task.id, bob.id, 'Bob enrolled by the Task');
      await h.engine?.settle();
      for (const [e, id] of [[eb, mail.id], [et, made.id]] as const) {
        const text = await handed(e.id);
        ex.ok(text.includes(id.toLowerCase()), `the id is handed: ${text.slice(0, 600)}`);
        ex.ok(!text.includes(address.toLowerCase()) && !text.includes('whitening quote'), `neither the address nor the title reaches the workflow: ${text.slice(0, 800)}`);
        const asKim = JSON.stringify(await enrollment(h, ex, e.id, KIM)).toLowerCase();
        ex.ok(!asKim.includes(address.toLowerCase()) && !asKim.includes('whitening quote'), `Kim reads neither: ${asKim.slice(0, 800)}`);
      }
    });
  }),
} satisfies AttackChecks;
