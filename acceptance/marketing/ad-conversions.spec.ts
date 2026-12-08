// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import type { In } from '../contracts/shared.ts';
import { O, opportunity, pipeline } from '../_support/crm.ts';
import { RUN_TOOLS, key, live, manual, run, type Step } from '../_support/workflows.ts';
import { S, contactOf, form, publishForm, visitor } from '../_support/sites.ts';
import { A, adAccount, emailSha, fakeAds } from './ads-support.ts';
import { ADMIN, BIRCH_ADMIN, DAY, MINUTE, OWNER, asLacking, call, done, now, pass, poll, refused, rest } from './helpers.ts';

const CONFIGURED = ['ad-accounts.connect', 'ad-conversions.configure', 'ad-conversions.list'];
const WON = [...CONFIGURED, 'contacts.create', 'pipelines.create', 'opportunities.create', 'opportunities.status.set'];

export const uses: BindingFile['uses'] = {
  'marketing.ads.conversions.ac1': [...WON, 'sites.forms.create', 'sites.forms.update', 'sites.forms.submit', 'sites.submissions.get'],
  'marketing.ads.conversions.ac2': WON,
  'marketing.ads.conversions.ac3': WON,
  'marketing.ads.conversions.ac4': WON,
  'marketing.ads.conversions.ac5': WON,
  'marketing.ads.conversions.ac6': [...RUN_TOOLS, 'ad-accounts.connect', 'ad-conversions.send', 'contacts.create'],
  'marketing.ads.conversions.ac7': ['ad-accounts.connect', 'ad-conversions.configure'],
};

let made = 0;
const stamp = (h: Harness) => `${now(h).toString(36)}${++made}${Math.random().toString(36).slice(2, 6)}`;

const sending = new WeakMap<Harness, string[]>();

async function sendingWins(h: Harness, expect: Expect) {
  for (const earlier of sending.get(h) ?? []) await done(expect, rest(h, ADMIN), A.ConversionConfigure, { adAccountId: earlier, events: [] }, "an earlier step's ad account no longer taking won Opportunities");
  const connected = await adAccount(h, expect);
  sending.set(h, [connected.account.id]);
  const set = await done(expect, rest(h, ADMIN), A.ConversionConfigure, { adAccountId: connected.account.id, events: ['opportunity-won'] }, 'sending won Opportunities as conversions');
  expect.equal(set.events, ['opportunity-won'], 'won Opportunities go as conversions');
  return connected;
}

async function person(h: Harness, expect: Expect, firstName: string, extra: Partial<In<typeof C.ContactCreate>> = {}): Promise<{ id: string; email: string }> {
  const email = `conv.${stamp(h)}@example.com`;
  const c = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName, email, ...extra }, `adding ${firstName}`);
  return { id: c.id, email };
}

async function win(h: Harness, expect: Expect, contactId: string, closedOn?: string): Promise<string> {
  const p = await pipeline(h, expect);
  const o = await opportunity(h, expect, p, p.stages[0]?.name ?? 'New', { contactId, units: 1_000 });
  await done(expect, rest(h, OWNER), O.StatusSet, { id: o.id, status: 'won', ...(closedOn === undefined ? {} : { closedOn }) }, 'winning the Opportunity');
  return o.id;
}

async function conversionsOf(h: Harness, expect: Expect, adAccountId: string, contactId: string) {
  return (await done(expect, rest(h, ADMIN), A.ConversionList, { adAccountId, contactId }, "listing the Contact's conversions")).conversions;
}

const atNetwork = (h: Harness, ref: string, email: string) => fakeAds(h).conversions(ref).filter((c) => c.person.emailSha256 === emailSha(email));

function recorded(h: Harness, expect: Expect, adAccountId: string, contactId: string, what: string) {
  return poll(async () => (await conversionsOf(h, expect, adAccountId, contactId))[0] ?? null, what, 30_000);
}

export default {
  'marketing.ads.conversions.ac1': async ({ h, expect }) => {
    const { ref } = await sendingWins(h, expect);
    const f = await publishForm(
      h,
      expect,
      await form(h, expect, 'Spring offer', [
        { key: 'name', label: 'Name', type: 'text', mapTo: 'contact.name' },
        { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true },
      ]),
    );
    const email = `ada.click.${stamp(h)}@example.com`;
    const click = `Cj0KCQ${stamp(h)}`;
    const sent = await call(visitor(h), S.FormSubmit, { formId: f.id, answers: { name: 'Ada Clicker', email }, pageUrl: `https://acme-spring.example/offer?utm_source=google&gclid=${click}` });
    const answered = expect.done<{ submissionId: string | null }>(sent, 'Ada answers the form on the page she landed on from the ad');
    const adaId = await contactOf(h, expect, answered.submissionId);
    if (adaId === null) throw new Error('the submission made no Contact');
    await win(h, expect, adaId);
    const got = await poll(async () => (atNetwork(h, ref, email).length > 0 ? atNetwork(h, ref, email) : null), 'the conversion at the network', 30_000);
    expect.equal(got.length, 1, 'the network receives one conversion');
    const one = got[0];
    expect.equal(one?.person.emailSha256, emailSha(email), "with Ada's hashed email");
    expect.equal(one?.clickId, click, 'the click id');
    expect.equal(one?.valueMicros, 1_000_000_000, 'the value of 1,000');
    expect.ok(typeof one?.currency === 'string' && /^[A-Z]{3}$/.test(one.currency), `and the currency (${String(one?.currency)})`);
  },

  'marketing.ads.conversions.ac2': async ({ h, expect }) => {
    const { account, ref } = await sendingWins(h, expect);
    await asLacking(h, 'marketing', ['manage-settings'], async (sam) =>
      refused(expect, await call(sam, A.ConversionConfigure, { adAccountId: account.id, events: [] }), 'forbidden', 'turning the conversions off'),
    );
    const bob = await person(h, expect, 'Bob');
    await win(h, expect, bob.id);
    await recorded(h, expect, account.id, bob.id, "Bob's conversion");
    expect.equal(atNetwork(h, ref, bob.email).length, 1, 'won Opportunities still go as conversions');
  },

  'marketing.ads.conversions.ac3': async ({ h, expect }) => {
    const { account, ref } = await sendingWins(h, expect);
    fakeAds(h).rejectOlderThan(7);
    const cy = await person(h, expect, 'Cy');
    await win(h, expect, cy.id, new Date(now(h) - 10 * DAY).toISOString().slice(0, 10));
    const first = await recorded(h, expect, account.id, cy.id, "Cy's conversion");
    expect.equal(first.status, 'rejected', 'it is recorded as rejected');
    expect.ok(/7 days/.test(first.reason ?? ''), `with the network's reason (${first.reason ?? 'none'})`);
    await pass(h, 30 * MINUTE);
    const later = (await conversionsOf(h, expect, account.id, cy.id))[0];
    expect.equal(later?.attempts, 1, 'and it is not retried');
    expect.equal(later?.status, 'rejected', 'it stays rejected');
    expect.equal(atNetwork(h, ref, cy.email).length, 0, 'the network holds none of it');
  },

  'marketing.ads.conversions.ac4': async ({ h, expect }) => {
    const { account, ref } = await sendingWins(h, expect);
    fakeAds(h).timeoutNext();
    const di = await person(h, expect, 'Di');
    await win(h, expect, di.id);
    const first = await recorded(h, expect, account.id, di.id, "Di's conversion");
    expect.equal(first.status, 'retrying', 'the timed-out conversion waits to be sent again');
    await pass(h, 6 * MINUTE);
    await h.engine?.settle();
    const after = await poll(async () => {
      const c = (await conversionsOf(h, expect, account.id, di.id))[0];
      return c?.status === 'sent' ? c : null;
    }, 'the retried conversion to be sent', 30_000);
    expect.ok(after.attempts >= 2, `it was retried (${after.attempts} attempts)`);
    const held = atNetwork(h, ref, di.email);
    expect.equal(held.length, 1, 'the network holds one conversion');
    expect.equal(held[0]?.eventId, first.eventId, 'matched by its event id');
  },

  'marketing.ads.conversions.ac5': async ({ h, expect }) => {
    const { account, ref } = await sendingWins(h, expect);
    const ada = await person(h, expect, 'Ada', { address: { lines: ['12 rue de Rivoli'], city: 'Paris', region: null, postalCode: '75004', country: 'FR' } });
    await win(h, expect, ada.id);
    const c = await recorded(h, expect, account.id, ada.id, "the record of Ada's conversion");
    expect.equal(c.status, 'skipped', 'no conversion is sent');
    expect.ok(/consent/i.test(c.reason ?? ''), `and the record says why (${c.reason ?? 'none'})`);
    expect.equal(atNetwork(h, ref, ada.email).length, 0, 'the network receives nothing for her');
  },

  'marketing.ads.conversions.ac6': async ({ h, expect }) => {
    const { account, ref } = await adAccount(h, expect);
    const bob = await person(h, expect, 'Bob');
    const step: Step = { id: key('conv'), kind: 'tool', tool: 'ad-conversions.send', input: { adAccountId: account.id, contactId: '{{record.id}}', name: 'Lead' } };
    const wf = await live(h, expect, 'Send a lead conversion', manual([step]));
    expect.equal((await run(h, expect, wf.id, bob.id)).status, 'finished', 'Bob passes the send-conversion step');
    expect.equal(atNetwork(h, ref, bob.email).length, 1, 'one conversion for Bob reaches the fake ad network');
  },

  'marketing.ads.conversions.ac7': async ({ h, expect }) => {
    const { account } = await adAccount(h, expect);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const theirs = await call(birch, A.ConversionConfigure, { adAccountId: account.id, events: ['opportunity-won'] });
    refused(expect, theirs, 'not_found', "Birch's Admin setting Birch's conversions to Acme's ad account");
    expect.equal(theirs, await call(birch, A.ConversionConfigure, { adAccountId: '00000000-0000-7000-8000-00000000abcd', events: ['opportunity-won'] }), 'exactly as for an id that never existed');
  },
} satisfies Bindings;
