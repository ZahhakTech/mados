// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as CS from '../contracts/consent.ts';
import * as C from '../contracts/contacts.ts';
import * as RP from '../contracts/reporting.ts';
import { W, trigger } from '../_support/workflows.ts';
import { allEnrollments, listening, LISTEN_TOOLS } from '../workflows/helpers-triggers.ts';
import { A, LEAD_MAPPING as MAPPING, META_LEAD_TOOLS, metaLeadAd } from './ads-support.ts';
import { ADMIN, BIRCH_ADMIN, MINUTE, OWNER, SAM, asLacking, call, done, now, pass, poll, refused, rest } from './helpers.ts';

const FOUND = [...META_LEAD_TOOLS, 'contacts.list', 'contacts.get'];

export const uses: BindingFile['uses'] = {
  'marketing.ads.leads.ac1': FOUND,
  'marketing.ads.leads.ac2': [...FOUND, 'contacts.create', 'attribution.get'],
  'marketing.ads.leads.ac3': [...META_LEAD_TOOLS, 'ad-leads.rejected.list'],
  'marketing.ads.leads.ac4': [...FOUND, 'ad-leads.rejected.list'],
  'marketing.ads.leads.ac5': [...FOUND, ...LISTEN_TOOLS],
  'marketing.ads.leads.ac6': [...FOUND, 'consent.list'],
  'marketing.ads.leads.ac7': FOUND,
};

let made = 0;
const stamp = (h: Harness) => `${now(h).toString(36)}${++made}${Math.random().toString(36).slice(2, 6)}`;
const freshEmail = (h: Harness) => `lead.${stamp(h)}@example.com`;
const freshPhone = () => `+1202555${String(Date.now() + ++made).slice(-4)}`;

async function withEmail(h: Harness, expect: Expect, email: string, who = OWNER, subAccount = 'Acme') {
  return done(expect, rest(h, who, subAccount), C.ContactList, { filter: { field: 'email', op: 'is', value: email }, limit: 10 }, `finding Contacts with ${email} in ${subAccount}`);
}

async function arrives(h: Harness, expect: Expect, email: string, what: string) {
  const row = await poll(async () => (await withEmail(h, expect, email)).contacts[0] ?? null, what, 30_000);
  return done(expect, rest(h, OWNER), C.ContactGet, { id: row.id }, 'reading the Contact');
}

export default {
  'marketing.ads.leads.ac1': async ({ h, expect }) => {
    const lead = await metaLeadAd(h, expect);
    const email = freshEmail(h);
    const phone = freshPhone();
    await lead.answer({ full_name: 'Nia Fairweather', email, phone_number: phone });
    const c = await arrives(h, expect, email, 'a Contact from the answer within a minute');
    expect.equal([c.firstName, c.lastName], ['Nia', 'Fairweather'], 'with the answered name');
    expect.equal(c.email, email, 'email');
    expect.ok((c.phone ?? '').replace(/\D/g, '').endsWith(phone.replace(/\D/g, '').slice(-10)), `and phone (${c.phone ?? 'none'})`);
    expect.ok((c.source ?? '').includes(lead.ad.name), `and the ad as its source (${c.source ?? 'none'})`);
  },

  'marketing.ads.leads.ac2': async ({ h, expect }) => {
    const lead = await metaLeadAd(h, expect);
    const email = freshEmail(h);
    const ada = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: 'Ada', lastName: 'Lovelace', email }, 'Ada, who already exists');
    await h.clock.advance(5 * MINUTE);
    await lead.answer({ full_name: 'Ada Byron', email });
    const found = await poll(async () => {
      const c = await done(expect, rest(h, OWNER), C.ContactGet, { id: ada.id }, 'reading Ada');
      return c.lastName === 'Byron' ? c : null;
    }, 'Ada updated from the answer', 30_000);
    expect.equal((await withEmail(h, expect, email)).count, 1, 'Ada is not duplicated');
    const sources = await done(expect, rest(h, OWNER), RP.AttributionGet, { contactId: ada.id }, "reading Ada's sources");
    const latest = JSON.stringify(sources.latest);
    expect.ok(latest.includes(lead.ad.name) || (found.source ?? '').includes(lead.ad.name), `her latest source is the ad (latest touch ${latest}; source ${found.source ?? 'none'})`);
  },

  'marketing.ads.leads.ac3': async ({ h, expect }) => {
    const lead = await metaLeadAd(h, expect);
    await asLacking(h, 'marketing', ['manage-settings'], async (sam) =>
      refused(expect, await call(sam, A.LeadMappingUpdate, { adId: lead.ad.id, mapping: { full_name: 'companyName', email: 'email' } }), 'forbidden', 'changing the field mapping'),
    );
    const read = await done(expect, rest(h, SAM), A.LeadRejectedList, { adId: lead.ad.id }, "reading the form's mapping");
    expect.equal(read.form?.mapping, MAPPING, 'the mapping is unchanged');
  },

  'marketing.ads.leads.ac4': async ({ h, expect }) => {
    const lead = await metaLeadAd(h, expect);
    const name = `Nomail${stamp(h).replace(/[^a-z]/g, '')}`;
    await lead.answer({ full_name: `${name} Person` });
    const rejected = await poll(async () => {
      const r = await done(expect, rest(h, SAM), A.LeadRejectedList, { adId: lead.ad.id }, "reading the form's rejected list");
      return r.rejected.length > 0 ? r.rejected : null;
    }, 'the answer in the rejected list', 30_000);
    expect.equal(rejected.length, 1, "the answer is kept in the form's rejected list");
    expect.ok(/email/i.test(rejected[0]?.reason ?? '') && /phone/i.test(rejected[0]?.reason ?? ''), `with the reason (${rejected[0]?.reason ?? 'none'})`);
    const named = await done(expect, rest(h, OWNER), C.ContactList, { filter: { field: 'firstName', op: 'is', value: name }, limit: 10 }, 'Contacts with that name');
    expect.equal(named.count, 0, 'no Contact is made');
  },

  'marketing.ads.leads.ac5': async ({ h, expect }) => {
    const lead = await metaLeadAd(h, expect);
    const wf = await listening(h, expect, `New ad leads ${stamp(h)}`, trigger(W.TRIGGERS.leadForm, { channelAccountId: lead.accountId }));
    const email = freshEmail(h);
    const answers = { full_name: 'Omar Twice', email };
    const first = await lead.answer(answers);
    await arrives(h, expect, email, 'the Contact from the first answer');
    await first.redeliver();
    await h.engine?.settle();
    expect.equal((await withEmail(h, expect, email)).count, 1, 'one Contact exists');
    const started = await poll(async () => {
      const all = await allEnrollments(h, expect, wf.id);
      return all.length > 0 ? all : null;
    }, 'the workflow to start', 30_000);
    await pass(h, MINUTE);
    expect.equal((await allEnrollments(h, expect, wf.id)).length, 1, `the workflow starts once (${started.length} at first)`);
  },

  'marketing.ads.leads.ac6': async ({ h, expect }) => {
    const wording = `Yes, Acme may email me offers (${stamp(h)}).`;
    const lead = await metaLeadAd(h, expect, wording);
    const email = freshEmail(h);
    const answeredAt = now(h);
    await lead.answer({ full_name: 'Pia Consent', email }, true);
    const c = await arrives(h, expect, email, 'the Contact from the answer');
    const ledger = await poll(async () => {
      const read = await done(expect, rest(h, ADMIN), CS.ConsentList, { contactId: c.id }, "reading Pia's consent ledger");
      return read.entries.some((e) => e.wording === wording) ? read : null;
    }, 'the consent in the ledger', 30_000);
    const entry = ledger.entries.find((e) => e.wording === wording);
    expect.ok(entry !== undefined, 'the consent ledger holds the wording shown on the form');
    if (!entry) return;
    expect.ok(Math.abs(Date.parse(entry.at.at) - answeredAt) < 5 * MINUTE, `with the time she answered (${entry.at.at})`);
    const evidence = JSON.stringify([entry.source, entry.evidence, entry.note]);
    expect.ok(evidence.includes(lead.ad.id) || evidence.includes(lead.ad.name), `and the ad as its evidence (${evidence})`);
  },

  'marketing.ads.leads.ac7': async ({ h, expect }) => {
    const lead = await metaLeadAd(h, expect);
    const email = freshEmail(h);
    const birchBefore = (await withEmail(h, expect, email, BIRCH_ADMIN, 'Birch')).count;
    await lead.answer({ full_name: 'Quinn Isolated', email });
    await arrives(h, expect, email, 'the Contact in Acme');
    expect.equal((await withEmail(h, expect, email)).count, 1, 'the Contact exists in Acme');
    expect.equal((await withEmail(h, expect, email, BIRCH_ADMIN, 'Birch')).count, birchBefore, "Birch's Contacts are unchanged");
    expect.equal(birchBefore, 0, 'and Birch has no Contact with that email');
  },
} satisfies Bindings;
