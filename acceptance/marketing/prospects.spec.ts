// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import { approvalOf } from '../_support/steps.ts';
import { usageOf } from '../_support/wallet-tools.ts';
import { email, live, manual } from '../_support/workflows.ts';
import * as R from '../contracts/records.ts';
import { BIRCH_ADMIN, M, SAM, asLacking, call, done, mentions, poll, refused, rest } from './helpers.ts';

const SEARCH = 'prospects.search';
const TOOLS = ['prospects.search', 'prospects.create', 'prospects.get', 'wallet.usage.list'];
const MISSING = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';

interface FakeProspects {
  failNext(reason: string): void;
  calls(): { searches: number; audits: number };
}

function provider(h: Harness): FakeProspects {
  const found = (h.fakes as unknown as Record<string, FakeProspects | undefined>)['prospects'];
  if (!found) throw new Error("the harness has no fake data provider for prospects (h.fakes.prospects) yet");
  return found;
}

async function searches(h: Harness, expect: Expect): Promise<number> {
  const usage = await usageOf(h, expect, h.world.subAccount('Acme').id);
  return usage.filter((u) => u.item === SEARCH && ['settled', 'charged', 'charged_late'].includes(u.outcome)).reduce((sum, u) => sum + u.units, 0);
}

async function searchesReach(h: Harness, expect: Expect, want: number): Promise<number> {
  let last = -1;
  await poll(async () => {
    last = await searches(h, expect);
    return last >= want ? true : null;
  }, `${want} searches charged`, 20_000).catch(() => undefined);
  return last;
}

const bakeries = (h: Harness, expect: Expect, who = SAM) => done(expect, rest(h, who), M.ProspectSearch, { category: 'bakery', city: 'Lyon' }, 'searching for bakeries in Lyon');

export const uses: BindingFile['uses'] = {
  'marketing.prospect.find.ac1': TOOLS,
  'marketing.prospect.find.ac2': TOOLS,
  'marketing.prospect.find.ac3': TOOLS,
  'marketing.prospect.find.ac4': TOOLS,
  'marketing.prospect.find.ac5': [...TOOLS, 'prospects.drafts.save'],
  'marketing.prospect.find.ac6': [...TOOLS, 'records.bulk.start', 'workflows.create', 'workflows.publish'],
  'marketing.prospect.find.ac7': TOOLS,
};

export default {
  'marketing.prospect.find.ac1': async ({ h, expect }) => {
    const before = await searches(h, expect);
    const found = await bakeries(h, expect);
    expect.equal(found.results.length, 10, 'the provider finds 10 bakeries in Lyon');
    const chosen = found.results.slice(0, 3);
    for (const r of chosen) {
      const p = await done(expect, rest(h, SAM), M.ProspectCreate, { ref: r.ref }, `adding ${r.name}`);
      expect.equal([p.name, p.address, p.phone, p.website, p.source.kind, p.source.ref], [r.name, r.address, r.phone, r.website, 'provider', r.ref], `${r.name} is a prospect with its public details and the provider as source`);
    }
    expect.equal((await searchesReach(h, expect, before + 1)) - before, 1, 'and the search is charged to the Wallet once');
  },

  'marketing.prospect.find.ac2': async ({ h, expect }) => {
    const before = await searches(h, expect);
    const calls = provider(h).calls().searches;
    await asLacking(h, 'marketing', ['create'], async (d) => refused(expect, await call(d, M.ProspectSearch, { category: 'bakery', city: 'Lyon' }), 'forbidden', 'searching for prospects'));
    expect.equal(provider(h).calls().searches, calls, 'the provider is not asked');
    expect.equal(await searches(h, expect), before, 'nothing is charged');
  },

  'marketing.prospect.find.ac3': async ({ h, expect }) => {
    const before = await searches(h, expect);
    provider(h).failNext('down for maintenance');
    const message = refused(expect, await call(rest(h, SAM), M.ProspectSearch, { category: 'bakery', city: 'Lyon' }), 'invalid_input', 'searching while the provider is down', 'category');
    mentions(expect, message, ['unavailable'], 'saying the provider is unavailable');
    expect.equal(await searches(h, expect), before, 'nothing is charged');
  },

  'marketing.prospect.find.ac4': async ({ h, expect }) => {
    const found = await bakeries(h, expect);
    const first = found.results[0];
    if (!first) throw new Error('no bakery found');
    const existing = first.prospectId ?? (await done(expect, rest(h, SAM), M.ProspectCreate, { ref: first.ref }, `adding ${first.name}`)).id;
    const again = await bakeries(h, expect);
    const same = again.results.find((r) => r.name === first.name);
    expect.equal(same?.prospectId, existing, `the search says ${first.name} is a prospect already`);
    const message = refused(expect, await call(rest(h, SAM), M.ProspectCreate, { ref: same?.ref ?? first.ref }), 'invalid_input', `adding ${first.name} again`, 'ref');
    mentions(expect, message, [first.name], 'naming the existing prospect');
  },

  'marketing.prospect.find.ac5': async ({ h, expect }) => {
    const found = await bakeries(h, expect);
    const fresh = found.results.filter((r) => r.prospectId === null).slice(0, 3);
    const prospects = [];
    for (const r of fresh) prospects.push(await done(expect, rest(h, SAM), M.ProspectCreate, { ref: r.ref }, `adding ${r.name}`));
    const assistant = h.inAppAssistant(SAM, { subAccount: 'Acme' }).driver('internal');
    const mails = fake(h, 'email').sent.length;
    const texts = h.fakes.sms.sent.length;
    for (const p of prospects) await done(expect, assistant, M.ProspectDraftSave, { prospectId: p.id, channel: 'email', subject: `A note for ${p.name}`, body: `Hello ${p.name}, we help bakeries like yours fill more tables.` }, `the assistant drafting outreach to ${p.name}`);
    for (const p of prospects) {
      const now = await done(expect, rest(h, SAM), M.ProspectGet, { id: p.id }, `reading ${p.name}`);
      expect.equal(now.drafts?.length ?? 0, 1, `a draft is saved on ${p.name}`);
    }
    expect.equal([fake(h, 'email').sent.length - mails, h.fakes.sms.sent.length - texts], [0, 0], 'and nothing is sent');
  },

  'marketing.prospect.find.ac7': async ({ h, expect }) => {
    const p = await done(expect, rest(h, SAM), M.ProspectCreate, { name: `Acme lead ${Date.now().toString(36)}`, city: 'Lyon' }, 'adding a prospect by hand');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const theirs = await call(birch, M.ProspectGet, { id: p.id });
    refused(expect, theirs, 'not_found', "Birch's Admin fetching Acme's prospect by id");
    expect.equal(theirs, await call(birch, M.ProspectGet, { id: MISSING }), 'exactly as for an id that never existed');
  },
  'marketing.prospect.find.ac6': async ({ h, expect }) => {
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) ids.push((await done(expect, rest(h, SAM), M.ProspectCreate, { name: `Bakery ${i} ${Date.now().toString(36)}`, city: 'Lyon', email: `bakery${i}.${Date.now().toString(36)}@example.com` }, `adding prospect ${i + 1}`)).id);
    const wf = await live(h, expect, `Outreach ${Date.now().toString(36)}`, manual([email('Hello from Acme', 'We bake with you in mind.')]));
    const assistant = h.assistant(SAM, { subAccount: 'Acme' }).driver('mcp');
    const mails = fake(h, 'email').sent.length;
    const outcome = await call(assistant, R.BulkStart, { kind: 'prospect' as never, selection: { ids }, action: { type: 'enrol', workflowId: wf.id } });
    approvalOf(expect, outcome, 'the assistant enrolling 50 prospects in a workflow that sends email');
    await h.engine?.settle();
    expect.equal(fake(h, 'email').sent.length - mails, 0, 'nothing is sent until a person approves');
  },
} satisfies Bindings;

export const failing: Bindings = {};
