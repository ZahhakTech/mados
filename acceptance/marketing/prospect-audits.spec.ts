// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { connectDomain, open, project } from '../_support/sites.ts';
import { usageOf } from '../_support/wallet-tools.ts';
import { withEmptyWallet } from '../_support/wallet.ts';
import { ADMIN, BIRCH_ADMIN, M, SAM, asLacking, attentionAbout, call, done, mentions, poll, refused, rest, visitor } from './helpers.ts';

const AUDIT = 'prospects.audit';
const TOOLS = ['prospects.search', 'prospects.create', 'prospects.get', 'prospects.audits.run', 'prospects.audits.get', 'wallet.usage.list'];
const AREAS = ['ads', 'ai-answers', 'listings', 'reviews', 'social', 'website'];
const MISSING = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';

async function audits(h: Harness, expect: Expect): Promise<number> {
  const usage = await usageOf(h, expect, h.world.subAccount('Acme').id);
  return usage.filter((u) => u.item === AUDIT && ['settled', 'charged', 'charged_late'].includes(u.outcome)).reduce((sum, u) => sum + u.units, 0);
}

async function auditsReach(h: Harness, expect: Expect, want: number): Promise<number> {
  let last = -1;
  await poll(async () => {
    last = await audits(h, expect);
    return last >= want ? true : null;
  }, `${want} audits charged`, 20_000).catch(() => undefined);
  return last;
}

async function northwind(h: Harness, expect: Expect) {
  const found = await done(expect, rest(h, SAM), M.ProspectSearch, { category: 'bakery', city: 'Lyon' }, 'searching for bakeries in Lyon');
  const result = found.results.find((r) => /northwind/i.test(r.name));
  if (!result) throw new Error(`the provider lists no Northwind among ${found.results.map((r) => r.name).join(', ')}`);
  if (result.prospectId !== null) return done(expect, rest(h, SAM), M.ProspectGet, { id: result.prospectId }, 'reading Northwind');
  return done(expect, rest(h, SAM), M.ProspectCreate, { ref: result.ref }, 'adding Northwind as a prospect');
}

async function audited(h: Harness, expect: Expect) {
  const p = await northwind(h, expect);
  return done(expect, rest(h, SAM), M.AuditRun, { prospectId: p.id }, "running Northwind's audit");
}

const tokenOf = (url: string): string => decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? '');

export const uses: BindingFile['uses'] = {
  'marketing.prospect.audit.ac1': TOOLS,
  'marketing.prospect.audit.ac2': TOOLS,
  'marketing.prospect.audit.ac3': [...TOOLS, 'needs-attention.list'],
  'marketing.prospect.audit.ac4': TOOLS,
  'marketing.prospect.audit.ac5': [...TOOLS, 'prospects.audits.share', 'prospects.audits.open', 'prospects.audits.page', 'sites.projects.create', 'sites.domains.add', 'sites.domains.verify'],
  'marketing.prospect.audit.ac6': [...TOOLS, 'prospects.audits.share', 'prospects.audits.revoke', 'prospects.audits.open', 'prospects.audits.page'],
  'marketing.prospect.audit.ac7': TOOLS,
};

export default {
  'marketing.prospect.audit.ac1': async ({ h, expect }) => {
    const before = await audits(h, expect);
    const a = await audited(h, expect);
    expect.equal(a.sections.map((s) => s.area).sort(), AREAS, 'the report holds website, reviews, listings, social, ads and AI-answer sections');
    expect.ok(a.sections.every((s) => typeof s.score === 'number' && s.score >= 0 && s.score <= 100), 'each scored');
    expect.equal((await auditsReach(h, expect, before + 1)) - before, 1, "the cost is charged to Acme's Wallet");
    expect.equal((await done(expect, rest(h, SAM), M.AuditGet, { id: a.id }, 'reading the audit')).prospectId, a.prospectId, 'and the audit is saved on the prospect');
  },

  'marketing.prospect.audit.ac2': async ({ h, expect }) => {
    const p = await northwind(h, expect);
    const before = await audits(h, expect);
    await asLacking(h, 'marketing', ['create'], async (d) => refused(expect, await call(d, M.AuditRun, { prospectId: p.id }), 'forbidden', 'running an audit'));
    expect.equal(await audits(h, expect), before, 'nothing is charged');
  },

  'marketing.prospect.audit.ac3': async ({ h, expect }) => {
    const p = await northwind(h, expect);
    const before = await audits(h, expect);
    await withEmptyWallet(h, async () => {
      refused(expect, await call(rest(h, SAM), M.AuditRun, { prospectId: p.id }), 'quota_exceeded', 'running an audit the Wallet cannot cover');
      const items = await attentionAbout(h, expect, ['wallet'], ADMIN);
      expect.ok(items.length > 0 && items.some((i) => /fund|top|add/i.test(`${i.fix.label} ${i.detail}`)), `Needs attention says the Wallet is empty, with a way to fund it (${JSON.stringify(items.map((i) => [i.title, i.fix.label]))})`);
    });
    expect.equal(await audits(h, expect), before, 'nothing runs or is charged');
  },

  'marketing.prospect.audit.ac4': async ({ h, expect }) => {
    const p = await done(expect, rest(h, SAM), M.ProspectCreate, { name: 'Nowhere Patisserie', website: 'https://nowhere-patisserie.example', city: 'Lyon' }, 'adding a business the provider does not know');
    const before = await audits(h, expect);
    const message = refused(expect, await call(rest(h, SAM), M.AuditRun, { prospectId: p.id }), 'not_found', 'running its audit');
    mentions(expect, message, ['Nowhere Patisserie'], 'the result says the business was not found');
    expect.equal(await audits(h, expect), before, 'and nothing is charged');
  },

  'marketing.prospect.audit.ac5': async ({ h, expect }) => {
    const host = `audits-${Date.now().toString(36)}.acme-bakery.example`;
    const site = await project(h, expect, 'website', `Acme reports ${Date.now().toString(36)}`, { who: ADMIN });
    await connectDomain(h, expect, site, host);
    const a = await audited(h, expect);
    const shared = await done(expect, rest(h, SAM), M.AuditShare, { id: a.id, domain: host }, `sharing the audit on ${host}`);
    expect.equal(new URL(shared.url).host, host, `the link is on ${host}`);
    const page = await open(h, shared.url);
    expect.ok(page.status === 200 && page.body.includes(a.businessName), `the link opens the report on ${host} without signing in (${page.status})`);
    const shown = await done(expect, visitor(h), M.AuditOpen, { audit: tokenOf(shared.url) }, 'someone opening the link without signing in');
    expect.equal([shown.businessName, shown.sections.length], [a.businessName, a.sections.length], 'it shows the report');
    const seen = JSON.stringify(shown);
    expect.ok(!seen.includes(a.prospectId) && !seen.includes(a.id) && !seen.includes('@'), 'and nothing else from Acme');
  },

  'marketing.prospect.audit.ac6': async ({ h, expect }) => {
    const a = await audited(h, expect);
    const shared = await done(expect, rest(h, SAM), M.AuditShare, { id: a.id }, 'sharing the audit');
    await done(expect, visitor(h), M.AuditOpen, { audit: tokenOf(shared.url) }, 'the link opening');
    await done(expect, rest(h, SAM), M.AuditRevoke, { id: a.id }, 'revoking the link');
    const after = await call(visitor(h), M.AuditOpen, { audit: tokenOf(shared.url) });
    expect.ok(!after.ok, `someone opening it after gets no report (${JSON.stringify(after).slice(0, 200)})`);
    const never = await call(visitor(h), M.AuditOpen, { audit: 'Zq'.repeat(tokenOf(shared.url).length).slice(0, tokenOf(shared.url).length) });
    expect.equal(after.ok ? null : [after.status, after.error.code], never.ok ? null : [never.status, never.error.code], 'answered as a link that never existed');
    expect.equal((await open(h, shared.url)).status, 404, 'the link shows no report');
  },

  'marketing.prospect.audit.ac7': async ({ h, expect }) => {
    const a = await audited(h, expect);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const theirs = await call(birch, M.AuditGet, { id: a.id });
    refused(expect, theirs, 'not_found', "Birch's Admin opening Acme's audit by id");
    expect.equal(theirs, await call(birch, M.AuditGet, { id: MISSING }), 'exactly as for an id that never existed');
  },
} satisfies Bindings;
