// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { E, SENT_TOOLS, businessEvents, mailTo, sent } from '../_support/email.ts';
import * as P from '../contracts/platform.ts';
import { ADDRESSES, record } from '../consent/support.ts';
import { fake } from '../_support/fakes.ts';
import { ADMIN, BIRCH_ADMIN, ada, bob, call, done, poll, rest, withRole, ident } from '../_support/steps.ts';


const PARIS = ADDRESSES.paris;

type Events = Awaited<ReturnType<typeof read>>;

async function read(h: Harness, expect: Expect, emailId: string, who = ADMIN) {
  return done(expect, rest(h, who), E.EventList, { emailId }, `${who} opens the email's events`);
}

async function until(h: Harness, expect: Expect, emailId: string, check: (events: Events) => boolean, what: string): Promise<Events> {
  return poll(async () => {
    const events = await read(h, expect, emailId);
    return check(events) ? events : null;
  }, what);
}

const count = (events: Events, type: string) => events.events.filter((e) => e.type === type).length;

const SEND = [...SENT_TOOLS, 'contacts.create'];

export const uses: BindingFile['uses'] = {
  'email.events.track.ac1': [...SEND],
  'email.events.track.ac2': [...SEND],
  'email.events.track.ac3': [...SEND, 'tracking.set', 'consent.record'],
  'email.events.track.ac4': [...SEND],
  'email.events.track.ac5': [...SEND],
  'email.events.track.ac6': [...SEND],
  'email.events.track.ac7': [...SEND],
};


export default {
  'email.events.track.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const record = await sent(h, expect, a.id, ident(h, 'ada@example.com'), 'Sam');
    const since = new Date();
    const provider = fake(h, 'email');
    await provider.report(record.providerId, 'delivered');
    await h.clock.advance(60_000);
    await provider.report(record.providerId, 'opened');
    await provider.report(record.providerId, 'clicked', { url: 'https://acme.example/offer' });
    const events = await until(h, expect, record.id, (x) => ['delivered', 'opened', 'clicked'].every((t) => count(x, t) > 0), 'delivered, opened and clicked');
    for (const type of ['delivered', 'opened', 'clicked']) {
      expect.equal(count(events, type), 1, `one ${type} event, with its time`);
    }
    for (const type of ['email.delivered', 'email.opened', 'email.clicked']) {
      const emitted = await poll(async () => {
        const found = await businessEvents(h, type, since);
        return found.length ? found : null;
      }, `the ${type} event`);
      expect.equal(emitted.length, 1, `one ${type} event is emitted for workflows`);
    }
  },
  'email.events.track.ac2': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const record = await sent(h, expect, b.id, ident(h, 'bob@example.com'), 'Sam');
    const since = new Date();
    await fake(h, 'email').report(record.providerId, 'delivered');
    await fake(h, 'email').report(record.providerId, 'clicked', { url: 'https://acme.example/offer', scanner: true });
    const events = await until(h, expect, record.id, (x) => count(x, 'clicked') > 0, 'the scanner\'s click');
    expect.ok(events.events.filter((e) => e.type === 'clicked').every((e) => e.automated), 'the clicks are marked as automated');
    expect.equal(await businessEvents(h, 'email.clicked', since), [], 'and no click event reaches workflows');
  },
  'email.events.track.ac3': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const before = await done(expect, admin, P.TrackingSet, {}, 'reading the tracking settings');
    const rule = { purpose: 'marketing', countries: ['EU'], opens: false };
    try {
      const set = await done(expect, admin, P.TrackingSet, { emailRules: [rule, ...(before.emailRules ?? [])] }, 'turning open tracking off for marketing email to EU recipients');
      expect.equal(set.emailRules?.[0], rule, "Acme's choice is kept");
      const a = await ada(h, expect, { address: PARIS });
      const address = ident(h, 'ada@example.com');
      await record(h, expect, { contactId: a.id, channel: 'email', purpose: 'marketing', source: 'web-form', wording: 'Yes, email me offers.' }, 'Ada agreeing to marketing email');
      const mark = fake(h, 'email').sent.length;
      const email = await sent(h, expect, a.id, address, ADMIN, { purpose: 'marketing' });
      const mail = await poll(async () => mailTo(h, mark, address).at(-1) ?? null, 'the email at the fake provider');
      expect.ok(!/<img\b/i.test(mail.html ?? ''), `the email has no open pixel: ${(mail.html ?? '').slice(0, 400)}`);
      expect.equal((await read(h, expect, email.id)).tracking.opens, 'not-tracked', 'its events show opens as not tracked');
    } finally {
      await done(expect, admin, P.TrackingSet, { emailRules: before.emailRules ?? [] }, 'tracking as it was, for later steps');
    }
  },
  'email.events.track.ac4': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const record = await sent(h, expect, b.id, ident(h, 'bob@example.com'));
    await withRole(h, 'Kim', 'assigned', async () => {
      expect.refused(await call(rest(h, 'Kim'), E.EventList, { emailId: record.id }), 'not_found', "Kim opens the events of an email to Bob, whom she does not own");
    });
  },
  'email.events.track.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const record = await sent(h, expect, a.id, ident(h, 'ada@example.com'));
    const since = new Date();
    const before = (await read(h, expect, record.id)).events.length;
    const result = await fake(h, 'email').report(record.providerId, 'delivered', { signature: 'wrong' });
    expect.ok(result.status >= 400 && result.status < 500, `the report is rejected (${result.status})`);
    expect.equal((await read(h, expect, record.id)).events.length, before, 'nothing is recorded');
    expect.equal(await businessEvents(h, 'email.delivered', since), [], 'or emitted');
  },
  'email.events.track.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const record = await sent(h, expect, a.id, ident(h, 'ada@example.com'));
    const since = new Date();
    await fake(h, 'email').report(record.providerId, 'delivered', { times: 2 });
    const events = await until(h, expect, record.id, (x) => count(x, 'delivered') > 0, 'the delivery');
    expect.equal(count(events, 'delivered'), 1, 'one delivery is recorded');
    expect.equal((await businessEvents(h, 'email.delivered', since)).length, 1, 'and one event is emitted');
  },
  'email.events.track.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const record = await sent(h, expect, a.id, ident(h, 'ada@example.com'));
    expect.refused(await call(rest(h, BIRCH_ADMIN, 'Birch'), E.EventList, { emailId: record.id }), 'not_found', "the Admin of Birch opens that email's events");
  },
} satisfies Bindings;
