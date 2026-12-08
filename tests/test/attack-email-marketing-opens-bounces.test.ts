// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { DAY, HOUR, MINUTE, SAM, allSettled, bootMarketing, campaign, delivered, get, later, mailsTo, ok, readers, report, rest, results, sendNow, sender, sentMails, sesNotice, type OutboundEmail, type Reader, type Sent } from './attack-email-marketing.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootMarketing();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const PROXY = { userAgent: 'Mozilla/5.0', ipAddress: '17.58.63.14' };
const mailOf = (mails: readonly OutboundEmail[], reader: Reader | undefined): OutboundEmail => {
  const found = mails.find((m) => reader !== undefined && m.to.includes(reader.email));
  if (!found) throw new Error(`no email to ${reader?.email ?? 'the reader'}`);
  return found;
};
const contactsOf = async (id: string, event: string) => ok<{ contactIds: string[] }>(await rest(h, SAM).call('email-campaigns.results.contacts', { id, event }), `the Contacts who ${event}`).contactIds;

describe("opens a mail privacy proxy made, in a Campaign's results and its resend", () => {
  const seen = { notice: 0, opened: null as number | null, machineOpens: 0, notOpened: [] as string[], resent: [] as string[] };
  const who = { person: '', proxy: '', scanner: '' };
  beforeAll(async () => {
    const to = await readers(h, 3);
    const [person, proxy, scanner] = to.people;
    Object.assign(who, { person: person?.firstName, proxy: proxy?.firstName, scanner: scanner?.firstName });
    const c = await campaign(h, 'Summer terrace opening', to);
    const { mails } = await sendNow(h, c, to);
    await report(h, mails, 'delivered');
    await report(h, [mailOf(mails, scanner)], 'opened', { scanner: true });
    await later(h, 10 * MINUTE);
    await report(h, [mailOf(mails, person)], 'opened');
    seen.notice = (await sesNotice(h, mailOf(mails, proxy), 'Open', PROXY)).status;
    const r = await results(h, c.id);
    seen.opened = r.opened.count;
    seen.machineOpens = r.machineOpens;
    const names = (ids: readonly string[]) => to.people.filter((p) => ids.includes(p.id)).map((p) => p.firstName);
    seen.notOpened = names(await contactsOf(c.id, 'not-opened'));
    const mark = sentMails(h).length;
    const again = ok<Sent>(await rest(h, SAM).call('email-campaigns.resend', { id: c.id, subject: 'In case you missed our terrace opening' }), 'resending to those who did not open');
    await allSettled(h, again);
    seen.resent = to.people.filter((p) => mailsTo(h, mark, to).some((m) => m.to.includes(p.email))).map((p) => p.firstName);
  }, 8 * 60_000);

  it("regression: the provider's own open notice is taken, a scanner's open counts as a machine's, and the resend goes to the scanned reader and not to the one who opened", () => {
    expect({ notice: seen.notice, scannerNotOpened: seen.notOpened.includes(who.scanner), personNotOpened: seen.notOpened.includes(who.person), scannerResent: seen.resent.includes(who.scanner), personResent: seen.resent.includes(who.person) }).toEqual({
      notice: 200,
      scannerNotOpened: true,
      personNotOpened: false,
      scannerResent: true,
      personResent: false,
    });
  });

  it("regression: an open Apple's mail privacy proxy made ten minutes after delivery counts as a person's", () => {
    expect({ opened: seen.opened, machineOpens: seen.machineOpens }).toEqual({ opened: 1, machineOpens: 2 });
  });

  it('regression: the resend to those who did not open skips a reader whose only open was the mail privacy proxy', () => {
    expect({ notOpened: seen.notOpened.includes(who.proxy), resent: seen.resent.includes(who.proxy) }).toEqual({ notOpened: true, resent: true });
  });
});

describe('an A/B test judged by opens, one version opened only by the mail privacy proxy', () => {
  const seen = { test: [0, 0], notices: [] as number[], winner: null as string | null | undefined, status: '' as string | undefined, versions: [] as unknown[], restSubjects: [] as string[] };
  beforeAll(async () => {
    const to = await readers(h, 8);
    const c = await campaign(h, 'Weekend brunch', to, { subject: 'Brunch this weekend' });
    ok(await rest(h, SAM).call('email-campaigns.ab-test.set', { id: c.id, variant: { subject: 'Your table for brunch' }, testPercent: 50, waitHours: 1, judgeBy: 'opens' }), 'adding the second version');
    const mark = sentMails(h).length;
    const sent = ok<Sent>(await rest(h, SAM).call('email-campaigns.schedule', { id: c.id }), 'sending the test');
    await allSettled(h, sent);
    const test = mailsTo(h, mark, to);
    const a = test.filter((m) => m.subject === 'Brunch this weekend');
    const b = test.filter((m) => m.subject === 'Your table for brunch');
    seen.test = [a.length, b.length];
    await delivered(h, test);
    await later(h, 10 * MINUTE);
    for (const m of a) seen.notices.push((await sesNotice(h, m, 'Open', PROXY)).status);
    await report(h, b.slice(0, 1), 'opened');
    await later(h, HOUR);
    const end = Date.now() + 60_000;
    let all = await results(h, c.id);
    while (all.sends.length < 3 && Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      all = await results(h, c.id);
    }
    await allSettled(h, all);
    const now = await get(h, c.id);
    seen.winner = now.abTest?.winner;
    seen.status = now.abTest?.status;
    seen.versions = all.versions.map((v) => [v.version, v.opened]);
    seen.restSubjects = [...new Set(mailsTo(h, mark, to).filter((m) => !test.includes(m)).map((m) => m.subject))];
  }, 10 * 60_000);

  it('regression: the test sends two emails of each version, takes the notices, and decides after its hour, sending one version to the other four', () => {
    expect({ test: seen.test, notices: seen.notices, status: seen.status, rest: seen.restSubjects.length }).toEqual({ test: [2, 2], notices: [200, 200], status: 'decided', rest: 1 });
  });

  it("regression: the version only the mail privacy proxy opened wins the test over the one a person opened", () => {
    expect({ winner: seen.winner, rest: seen.restSubjects }).toEqual({ winner: 'b', rest: ['Your table for brunch'] });
  });
});

describe('an address that keeps bouncing softly', () => {
  const seen = { afterThree: { statuses: [] as string[], next: '', suppressed: 0 }, mixed: { next: '', suppressed: 0 }, aWeek: { next: '', suppressed: 0 } };
  let from = '';
  async function sendTo(reader: Reader, subject: string): Promise<{ status: string; mail: OutboundEmail | null }> {
    const mark = sentMails(h).length;
    const out = ok<{ id: string; status: string }>(await rest(h, SAM).call('email.send', { to: reader.email, contactId: reader.id, from, subject, text: `Hi ${reader.firstName}, a table is free this Friday.`, purpose: 'marketing' }), `emailing ${reader.firstName}`);
    await h.engine?.settle();
    await later(h, MINUTE);
    const mail =
      sentMails(h)
        .slice(mark)
        .find((m) => m.to.includes(reader.email)) ?? null;
    return { status: mail === null ? out.status : 'sent', mail };
  }
  const soft = async (mail: OutboundEmail | null) => {
    if (mail === null) throw new Error('the email never reached the provider');
    await report(h, [mail], 'bounced', { bounce: 'temporary' });
  };
  const suppressions = async (reader: Reader) => ok<{ suppressions: { reason: string; clearedAt: string | null }[] }>(await rest(h, 'Acme Admin').call('email-suppressions.list', { address: reader.email }), 'listing suppressions').suppressions.filter((s) => s.clearedAt === null).length;

  beforeAll(async () => {
    from = await sender(h);
    const [three, mixed, aWeek] = (await readers(h, 3)).people;
    if (!three || !mixed || !aWeek) throw new Error('three readers');

    for (const subject of ['A table this Friday', 'A table this Saturday', 'A table this Sunday']) {
      const sent = await sendTo(three, subject);
      seen.afterThree.statuses.push(sent.status);
      await soft(sent.mail);
    }
    seen.afterThree.next = (await sendTo(three, 'A table next week')).status;
    seen.afterThree.suppressed = await suppressions(three);

    for (const step of ['soft', 'soft', 'delivered', 'soft', 'soft'] as const) {
      const sent = await sendTo(mixed, 'A table this Friday');
      if (step === 'soft') await soft(sent.mail);
      else if (sent.mail) await report(h, [sent.mail], 'delivered');
    }
    seen.mixed.next = (await sendTo(mixed, 'A table next week')).status;
    seen.mixed.suppressed = await suppressions(mixed);

    await soft((await sendTo(aWeek, 'A table this Friday')).mail);
    await later(h, 8 * DAY);
    await soft((await sendTo(aWeek, 'A table next Saturday')).mail);
    seen.aWeek.next = (await sendTo(aWeek, 'A table in a fortnight')).status;
    seen.aWeek.suppressed = await suppressions(aWeek);
  }, 10 * 60_000);

  it('regression: an address that bounced softly twice, was delivered to, and bounced softly twice more is not suppressed, and its next email goes', () => {
    expect({ firstThreeWent: seen.afterThree.statuses, mixed: seen.mixed }).toEqual({ firstThreeWent: ['sent', 'sent', 'sent'], mixed: { next: 'sent', suppressed: 0 } });
  });

  it('regression: an address whose last three emails each bounced softly is emailed a fourth time', () => {
    expect(seen.afterThree.next === 'sent' ? 'sent' : 'stopped').toBe('stopped');
    expect(seen.afterThree.suppressed).toBeGreaterThan(0);
  });

  it('regression: an address still bouncing softly eight days on, with nothing delivered between, is emailed again', () => {
    expect(seen.aWeek.next === 'sent' ? 'sent' : 'stopped').toBe('stopped');
    expect(seen.aWeek.suppressed).toBeGreaterThan(0);
  });
});

describe("hard and soft bounces in a Campaign's results", () => {
  const seen = { emails: 0, delivered: null as number | null, bounced: null as number | null, bouncedContacts: [] as string[], hard: null as number | null, soft: null as number | null, hardSuppressed: '', softSuppressed: '' };
  const who = { softThenDelivered: '', hard: '', soft: '' };
  function figure(value: unknown, key: RegExp): number | null {
    if (value === null || typeof value !== 'object') return null;
    for (const [name, inner] of Object.entries(value)) {
      if (key.test(name)) {
        if (typeof inner === 'number') return inner;
        const count = (inner as { count?: unknown } | null)?.count;
        if (typeof count === 'number') return count;
      }
      const deeper = figure(inner, key);
      if (deeper !== null) return deeper;
    }
    return null;
  }
  beforeAll(async () => {
    const to = await readers(h, 4);
    const [fine, softThenDelivered, hard, soft] = to.people;
    Object.assign(who, { softThenDelivered: softThenDelivered?.firstName, hard: hard?.firstName, soft: soft?.firstName });
    const c = await campaign(h, 'Autumn tasting menu', to);
    const { mails } = await sendNow(h, c, to);
    await report(h, [mailOf(mails, fine)], 'delivered');
    await report(h, [mailOf(mails, softThenDelivered)], 'bounced', { bounce: 'temporary' });
    await later(h, 10 * MINUTE);
    await report(h, [mailOf(mails, softThenDelivered)], 'delivered');
    await report(h, [mailOf(mails, soft)], 'bounced', { bounce: 'temporary' });
    await report(h, [mailOf(mails, hard)], 'bounced', { bounce: 'mailbox-does-not-exist' });
    const r = await results(h, c.id);
    Object.assign(seen, { emails: r.emails, delivered: r.delivered.count, bounced: r.bounced.count, hard: figure(r, /hard|permanent/i), soft: figure(r, /soft|temporary|transient/i) });
    const ids = await contactsOf(c.id, 'bounced');
    seen.bouncedContacts = to.people.filter((p) => ids.includes(p.id)).map((p) => p.firstName);
    const listed = async (reader: Reader | undefined) => ok<{ suppressions: unknown[] }>(await rest(h, 'Acme Admin').call('email-suppressions.list', { address: reader?.email }), 'listing suppressions').suppressions.length;
    seen.hardSuppressed = (await listed(hard)) > 0 ? 'suppressed' : 'not suppressed';
    seen.softSuppressed = (await listed(soft)) > 0 ? 'suppressed' : 'not suppressed';
  }, 8 * 60_000);

  it('regression: of four emails two are delivered, the hard bounce suppresses its address and one soft bounce does not, and the hard-bounced reader is among the bounced', () => {
    expect({ emails: seen.emails, delivered: seen.delivered, hard: seen.hardSuppressed, soft: seen.softSuppressed, hardListed: seen.bouncedContacts.includes(who.hard) }).toEqual({ emails: 4, delivered: 2, hard: 'suppressed', soft: 'not suppressed', hardListed: true });
  });

  it('regression: a reader whose email was delivered after one soft bounce is listed among the bounced', () => {
    expect(seen.bouncedContacts.includes(who.softThenDelivered)).toBe(false);
  });

  it("regression: a Campaign's results give one bounced figure, hard and soft together", () => {
    expect(seen.hard).toBe(1);
    expect(seen.soft ?? 0).toBeGreaterThanOrEqual(1);
  });
});
