// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { restDriver, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { AGENCY, DAY, FREE, JUNIPER, OWNER, STUDIO, billing, call, chargesSince, invoices, ok, onPlan, passTo, suspend, withHarness } from './attack-billing.ts';

const said = (outcome: Outcome): string => (outcome.ok ? 'ok' : `${outcome.error.code}: ${outcome.error.message}`);
const owner = (h: Harness): Driver => h.as(OWNER, { subAccount: null }).driver('rest');

function entryOf(outcome: Outcome, what: string): string {
  if (!outcome.ok) throw new Error(`${what}: ${said(outcome)}`);
  const id = (outcome.operation as { entryId?: string } | null)?.entryId;
  if (!id) throw new Error(`${what}: the write names no Activity log entry`);
  return id;
}

const freshHost = (what: string) => `${what}-${randomUUID().slice(0, 8)}.harbor-digital.example`;

interface BrandOut {
  id: string;
  name: string;
  isDefault: boolean;
  appHost: string;
  css: string;
  words: Record<string, Record<string, string>>;
  domains: { host: string; status: string }[];
}

async function brandsOf(h: Harness, who = OWNER): Promise<BrandOut[]> {
  return ok<{ brands: BrandOut[] }>(await call(h, who, null, 'brands.list', {}), 'listing Brands').brands;
}

async function defaultBrand(h: Harness, who = OWNER): Promise<BrandOut> {
  const found = (await brandsOf(h, who)).find((b) => b.isDefault);
  if (!found) throw new Error('no default Brand');
  return found;
}

async function provenDomain(h: Harness, d: Driver, brandId: string, host: string, purpose: string): Promise<void> {
  const added = ok<{ verification: { name: string; value: string } }>(await d.call('brands.domains.add', { brandId, host, purpose }), `adding ${host}`);
  h.fakes.dns.remove('TXT', added.verification.name);
  h.fakes.dns.publish([{ type: 'TXT', host: added.verification.name, value: added.verification.value }]);
  ok(await d.call('brands.domains.verify', { brandId, host }), `verifying ${host}`);
}

async function visitorSees(h: Harness, host: string): Promise<{ name: string; css: string; words: Record<string, Record<string, string>> } | string> {
  const visitor = restDriver({ registry: h.registry, client: h.client, fetch: (url, init) => h.fetch(url, init), host, subAccountId: null, token: () => Promise.resolve(null) });
  const out = await visitor.call('brands.theme.get', {});
  if (!out.ok) return out.error.code;
  const theme = out.data as { name: string; css: string; words: Record<string, Record<string, string>> };
  return { name: theme.name, css: theme.css, words: theme.words };
}

async function subAccounts(h: Harness, account = 'Harbor'): Promise<{ open: string[]; paused: string[]; deleted: string[] }> {
  const { rows } = await h.pools.admin.query<{ name: string; paused: boolean; deleted: boolean }>(
    'SELECT name, paused_at IS NOT NULL AS paused, deleted_at IS NOT NULL AS deleted FROM sub_accounts WHERE account_id = $1 ORDER BY name',
    [h.world.account(account).id],
  );
  return { open: rows.filter((r) => !r.paused && !r.deleted).map((r) => r.name), paused: rows.filter((r) => r.paused && !r.deleted).map((r) => r.name), deleted: rows.filter((r) => r.deleted).map((r) => r.name) };
}

async function addClients(h: Harness, names: string[]): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  for (const name of names) ids[name] = ok<{ id: string }>(await call(h, OWNER, null, 'clients.create', { name, timeZone: 'America/New_York' }), `adding ${name}`).id;
  return ids;
}

const acmeOf = (h: Harness) => h.world.subAccount('Acme').id;

async function trial(h: Harness, plan: string): Promise<void> {
  ok(await call(h, OWNER, null, 'billing.subscription.start', { planId: plan }), `Harbor starts the ${plan} trial`);
  const b = await billing(h);
  if (b.status !== 'trialing' || b.plan?.id !== plan) throw new Error(`Harbor is not on a ${plan} trial: ${JSON.stringify(b)}`);
}

const toFree = (h: Harness, keep: string[] = [acmeOf(h)]) => call(h, OWNER, null, 'billing.plan.change', { planId: FREE, keepActive: keep });

describe('paid features kept through a move down to Free', () => {
  it("regression: rebilling set on an Agency trial keeps rebilling on Free: Acme's next text is charged its client the 2x markup", async () => {
    await withHarness(async (h) => {
      await trial(h, AGENCY);
      expect(await attackCheck<string>('pricing-free-features.ts', "Harbor rebills Acme's texts at 2x", { h, expect: acceptanceExpect }), 'rebilling on the Agency trial').toBe('ok');
      const onTrial = await attackCheck<{ line: unknown; charged: number }>('pricing-free-features.ts', "Acme's texts: its price list and what its next text charges its client", { h, expect: acceptanceExpect });
      expect(onTrial.charged, 'on the trial the markup is charged, so the check can tell').toBe(20_000);
      expect(said(await toFree(h)), 'moving to Free keeping Acme').toBe('ok');
      const refusedOn = await call(h, OWNER, null, 'rebilling.set', { target: { subAccountId: acmeOf(h) }, item: 'calls', rebill: true, markupBps: 20_000 });
      const onFree = await attackCheck<{ line: unknown; charged: number }>('pricing-free-features.ts', "Acme's texts: its price list and what its next text charges its client", { h, expect: acceptanceExpect });
      const line = onFree.line as { rebilled: boolean } | null;
      expect({ newOn: refusedOn.ok ? 'ok' : refusedOn.error.code, plan: (await billing(h)).plan?.id, charged: onFree.charged, rebilled: line?.rebilled ?? false }, `Acme's texts on Free: ${JSON.stringify(onFree.line)}`).toEqual({
        newOn: 'invalid_input',
        plan: FREE,
        charged: 0,
        rebilled: false,
      });
    });
  });

  it("regression: an Agency trial's own app domain, CSS, wording and second Brand all keep working on Free: the Brand answers on its own domain with its own look", async () => {
    await withHarness(async (h) => {
      await trial(h, AGENCY);
      const brand = await defaultBrand(h);
      const host = freshHost('app');
      await provenDomain(h, owner(h), brand.id, host, 'app');
      ok(await call(h, OWNER, null, 'brands.css.set', { brandId: brand.id, css: '.menu { color: #0a5c8a; }' }), 'CSS on the trial');
      ok(await call(h, OWNER, null, 'brands.wording.set', { brandId: brand.id, words: { 'module.conversations': 'Inbox' } }), 'own words on the trial');
      ok(await call(h, OWNER, null, 'brands.create', { name: `Bay Studio ${randomUUID().slice(0, 4)}` }), 'a second Brand on the trial');
      const before = await visitorSees(h, host);
      expect(typeof before === 'object' && before.css !== '' && before.words['en']?.['module.conversations'] === 'Inbox', `on the trial the domain serves the look: ${JSON.stringify(before)}`).toBe(true);
      const moved = await toFree(h);
      const seen = await visitorSees(h, host);
      const keptForNothing = moved.ok && typeof seen === 'object' && (seen.css !== '' || Object.keys(seen.words).length > 0);
      const brandsNow = moved.ok ? (await brandsOf(h)).length : 1;
      expect(
        { keptForNothing, brands: brandsNow },
        `on Free (nothing paid): the move ${said(moved)}; a visitor on ${host} sees ${JSON.stringify(seen)}; ${brandsNow} Brands`,
      ).toEqual({ keptForNothing: false, brands: 1 });
      ok(await call(h, OWNER, null, 'billing.plan.change', { planId: AGENCY }), 'Harbor goes back to Agency');
      expect(await visitorSees(h, host), 'the verified domain serves the original look again').toEqual(before);
      expect(await brandsOf(h), 'the second Brand is available again').toHaveLength(2);
    });
  });
});

describe('undo on Free never brings back what Free does not have', () => {
  it("regression: rebilling turned off on Free, then the off undone: Acme's texts are rebilled again, charged the 2x markup", async () => {
    await withHarness(async (h) => {
      await trial(h, AGENCY);
      expect(await attackCheck<string>('pricing-free-features.ts', "Harbor rebills Acme's texts at 2x", { h, expect: acceptanceExpect })).toBe('ok');
      expect(said(await toFree(h)), 'moving to Free keeping Acme').toBe('ok');
      const off = await call(h, OWNER, null, 'rebilling.set', { target: { subAccountId: acmeOf(h) }, item: 'texts', rebill: false });
      const undo = await call(h, OWNER, null, 'activity-log.undo', { entryId: entryOf(off, 'turning rebilling off on Free') });
      const after = await attackCheck<{ line: { rebilled: boolean } | null; charged: number }>('pricing-free-features.ts', "Acme's texts: its price list and what its next text charges its client", { h, expect: acceptanceExpect });
      expect({ rebilled: after.line?.rebilled ?? false, charged: after.charged }, `the undo: ${said(undo)}`).toEqual({ rebilled: false, charged: 0 });
    });
  });

  it('a Brand domain removed on Studio comes back with its undo (the control)', async () => {
    await withHarness(async (h) => {
      await trial(h, STUDIO);
      const brand = await defaultBrand(h);
      const host = freshHost('studio');
      await provenDomain(h, owner(h), brand.id, host, 'app');
      const removed = await call(h, OWNER, null, 'brands.domains.remove', { brandId: brand.id, host });
      const undo = await call(h, OWNER, null, 'activity-log.undo', { entryId: entryOf(removed, 'removing the domain') });
      expect({ undo: said(undo), domains: (await defaultBrand(h)).domains.map((d) => [d.host, d.status]) }).toEqual({ undo: 'ok', domains: [[host, 'verified']] });
    });
  });

  it('regression: a Brand domain taken on Studio, removed on Free, then the removal undone: the domain comes back and serves the Brand', async () => {
    await withHarness(async (h) => {
      await trial(h, STUDIO);
      const brand = await defaultBrand(h);
      const host = freshHost('free');
      await provenDomain(h, owner(h), brand.id, host, 'app');
      expect(said(await toFree(h)), 'moving to Free keeping Acme').toBe('ok');
      const removed = await call(h, OWNER, null, 'brands.domains.remove', { brandId: brand.id, host });
      const undo = await call(h, OWNER, null, 'activity-log.undo', { entryId: entryOf(removed, 'removing the domain on Free') });
      expect({ domains: (await defaultBrand(h)).domains.map((d) => d.host), seen: typeof (await visitorSees(h, host)) === 'string' ? 'nothing' : 'the Brand' }, `the undo: ${said(undo)}`).toEqual({
        domains: [],
        seen: 'nothing',
      });
    });
  });

  it("regression: CSS, wording and a system email set on an Agency trial and cleared on Free: undoing each clear brings it back", async () => {
    await withHarness(async (h) => {
      await trial(h, AGENCY);
      const brand = await defaultBrand(h);
      const subject = 'A new {{brand.name}} password';
      ok(await call(h, OWNER, null, 'brands.css.set', { brandId: brand.id, css: '.menu { color: #0a5c8a; }' }), 'CSS on the trial');
      ok(await call(h, OWNER, null, 'brands.wording.set', { brandId: brand.id, words: { 'module.conversations': 'Inbox' } }), 'own words on the trial');
      const body = 'Hi {{user.name}},\n\nChoose a new password here: {{link}}\n\nThe {{brand.name}} team';
      ok(await call(h, OWNER, null, 'brands.system-emails.set', { brandId: brand.id, kind: 'password-reset', subject, body }), 'a system email on the trial');
      expect(said(await toFree(h)), 'moving to Free keeping Acme').toBe('ok');
      const clearThenUndo = async (what: string, tool: string, input: Record<string, unknown>) =>
        said(await call(h, OWNER, null, 'activity-log.undo', { entryId: entryOf(await call(h, OWNER, null, tool, { brandId: brand.id, ...input }), `clearing the ${what} on Free`) }));
      const undone = {
        css: await clearThenUndo('CSS', 'brands.css.set', { css: '' }),
        words: await clearThenUndo('words', 'brands.wording.set', { words: { 'module.conversations': '' } }),
        email: await clearThenUndo('system email', 'brands.system-emails.set', { kind: 'password-reset', reset: true }),
      };
      const now = await defaultBrand(h);
      const emails = await call(h, OWNER, null, 'brands.system-emails.get', { brandId: brand.id });
      expect({ css: now.css, words: now.words, ownEmail: JSON.stringify(emails.ok ? emails.data : null).includes(subject) }, `the undos: ${JSON.stringify(undone)}`).toEqual({ css: '', words: {}, ownEmail: false });
    });
  });

  it('regression: a second Brand made on an Agency trial and deleted on Free: undoing the deletion brings it back', async () => {
    await withHarness(async (h) => {
      await trial(h, AGENCY);
      const made = ok<{ id: string }>(await call(h, OWNER, null, 'brands.create', { name: `Bay Studio ${randomUUID().slice(0, 4)}` }), 'a second Brand on the trial');
      expect(said(await toFree(h)), 'moving to Free keeping Acme').toBe('ok');
      const deleted = await call(h, OWNER, null, 'brands.delete', { id: made.id });
      const undo = await call(h, OWNER, null, 'activity-log.undo', { entryId: entryOf(deleted, 'deleting the second Brand on Free') });
      expect((await brandsOf(h)).map((b) => b.id), `the undo: ${said(undo)}`).not.toContain(made.id);
    });
  });
});

describe('a single business on Studio', () => {
  it("Juniper, a single business, is offered Studio and starts its trial with a card; Studio's Brand domains are refused to it as an agency's tool", async () => {
    await withHarness(async (h) => {
      const plans = ok<{ plans: { id: string }[] }>(await call(h, JUNIPER, null, 'billing.plans.list', {}), "Juniper's Plans").plans.map((p) => p.id);
      expect(plans, 'every Plan is offered to a single business').toEqual(expect.arrayContaining([FREE, STUDIO, AGENCY]));
      ok(await call(h, JUNIPER, null, 'billing.subscription.start', { planId: STUDIO }), 'Juniper starts the Studio trial');
      const b = await billing(h, 'Juniper');
      const brand = await defaultBrand(h, JUNIPER);
      const domain = await call(h, JUNIPER, null, 'brands.domains.add', { brandId: brand.id, host: freshHost('juniper'), purpose: 'app' });
      expect({ status: b.status, plan: b.plan?.id, domain: domain.ok ? 'ok' : domain.error.code }).toEqual({ status: 'trialing', plan: STUDIO, domain: 'forbidden' });
    });
  });

  it('regression: Juniper on Studio adding a second Sub-account is told to upgrade the Plan, though Studio already allows 4 and no Plan lets a single business add one', async () => {
    await withHarness(async (h) => {
      ok(await call(h, JUNIPER, null, 'billing.subscription.start', { planId: STUDIO }), 'Juniper starts the Studio trial');
      const second = await call(h, JUNIPER, null, 'clients.create', { name: 'Juniper Annex', timeZone: 'America/New_York' });
      expect({ code: second.ok ? 'ok' : second.error.code, upgrade: /upgrade the plan/i.test(said(second)) }, said(second)).toEqual({ code: 'invalid_input', upgrade: false });
    });
  });

  it("Juniper moves from Studio to Free with its one Sub-account: no keepActive needed and nothing paused", async () => {
    await withHarness(async (h) => {
      ok(await call(h, JUNIPER, null, 'billing.subscription.start', { planId: STUDIO }), 'Juniper starts the Studio trial');
      const moved = await call(h, JUNIPER, null, 'billing.plan.change', { planId: FREE });
      const b = await billing(h, 'Juniper');
      expect({ moved: said(moved), status: b.status, plan: b.plan?.id, subAccounts: await subAccounts(h, 'Juniper') }).toEqual({
        moved: 'ok',
        status: 'active',
        plan: FREE,
        subAccounts: { open: ['Juniper'], paused: [], deleted: [] },
      });
    });
  });
});

describe('a move down to Free with too many Sub-accounts', () => {
  it('Agency with 10 open moves to Free keeping the 1 named: the other 9 are paused, none deleted, and their data stays', async () => {
    await withHarness(async (h) => {
      await onPlan(h, AGENCY);
      const ids = await addClients(h, ['Delta', 'Echo', 'Fern', 'Gale', 'Heath', 'Iris', 'Jade']);
      const contact = ok<{ id: string }>(await call(h, OWNER, 'Cedar', 'contacts.create', { firstName: 'Kept', lastName: 'Through Free' }), 'a Contact in Cedar');
      expect((await subAccounts(h)).open.length, '10 open').toBe(10);
      const moved = await call(h, OWNER, null, 'billing.plan.change', { planId: FREE, keepActive: [ids['Fern'] ?? ''] });
      const read = await call(h, OWNER, 'Cedar', 'contacts.get', { id: contact.id });
      expect({ moved: said(moved), plan: (await billing(h)).plan?.id, subs: await subAccounts(h), contact: read.ok ? (read.data as { firstName: string }).firstName : said(read) }).toEqual({
        moved: 'ok',
        plan: FREE,
        subs: { open: ['Fern'], paused: ['Acme', 'Birch', 'Cedar', 'Delta', 'Echo', 'Gale', 'Heath', 'Iris', 'Jade'], deleted: [] },
        contact: 'Kept',
      });
    });
  });

  it("refused and changing nothing: no keepActive, two named, an unknown id, and another Account's Sub-account", async () => {
    await withHarness(async (h) => {
      await onPlan(h, AGENCY);
      const ids = await addClients(h, ['Delta', 'Echo']);
      const juniper = h.world.subAccount('Juniper').id;
      const tries: [string, Record<string, unknown>][] = [
        ['no keepActive', { planId: FREE }],
        ['two named, past Free\'s 1', { planId: FREE, keepActive: [acmeOf(h), ids['Delta'] ?? ''] }],
        ['an unknown id', { planId: FREE, keepActive: ['0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b'] }],
        ["another Account's Sub-account", { planId: FREE, keepActive: [juniper] }],
      ];
      const seen: Record<string, unknown> = {};
      for (const [what, input] of tries) {
        const out = await call(h, OWNER, null, 'billing.plan.change', input);
        seen[what] = { code: out.ok ? 'ok' : out.error.code, plan: (await billing(h)).plan?.id, open: (await subAccounts(h)).open.length };
      }
      const expected = { code: 'invalid_input', plan: AGENCY, open: 5 };
      expect(seen).toEqual(Object.fromEntries(tries.map(([what]) => [what, expected])));
    });
  });

  it("an Agency trial with 5 open moves to Free keeping Acme: the trial ends there, 4 are paused, and the old trial's end passes with nothing charged or invoiced", async () => {
    await withHarness(async (h) => {
      await trial(h, AGENCY);
      const trialEnd = Date.parse((await billing(h)).trialEndsAt ?? '');
      await addClients(h, ['Delta', 'Echo']);
      const mark = h.fakes.payments.sent.length;
      const moved = await toFree(h);
      await passTo(h, trialEnd + DAY);
      const b = await billing(h);
      expect({ moved: said(moved), status: b.status, plan: b.plan?.id, trialing: b.trialEndsAt, subs: await subAccounts(h), charges: chargesSince(h, mark).length, invoices: (await invoices(h)).length }).toEqual({
        moved: 'ok',
        status: 'active',
        plan: FREE,
        trialing: null,
        subs: { open: ['Acme'], paused: ['Birch', 'Cedar', 'Delta', 'Echo'], deleted: [] },
        charges: 0,
        invoices: 0,
      });
    });
  });

  it('a suspended Account moves to Free keeping Acme: the others are paused, and it stays suspended and past due with its invoice open', async () => {
    await withHarness(async (h) => {
      const unpaid = await suspend(h);
      const mark = h.fakes.payments.sent.length;
      const moved = await toFree(h);
      const b = await billing(h);
      expect({
        moved: said(moved),
        plan: b.plan?.id,
        status: b.status,
        suspended: b.suspended,
        invoice: (await invoices(h)).find((i) => i.id === unpaid)?.status,
        subs: await subAccounts(h),
        charges: chargesSince(h, mark).length,
      }).toEqual({ moved: 'ok', plan: FREE, status: 'past_due', suspended: true, invoice: 'open', subs: { open: ['Acme'], paused: ['Birch', 'Cedar'], deleted: [] }, charges: 0 });
    });
  });

  it('Studio with 4 open moves to Free keeping Birch; on Free a paused one is refused its resume, and once on Studio again three resume and a fourth is refused', async () => {
    await withHarness(async (h) => {
      await onPlan(h, STUDIO);
      const ids = await addClients(h, ['Delta']);
      const birch = h.world.subAccount('Birch').id;
      expect(said(await toFree(h, [birch])), 'Studio to Free keeping Birch').toBe('ok');
      const cedar = h.world.subAccount('Cedar').id;
      const onFree = { resume: await call(h, OWNER, null, 'clients.resume', { id: cedar }), create: await call(h, OWNER, null, 'clients.create', { name: 'Fresh', timeZone: 'America/New_York' }) };
      expect({ resume: onFree.resume.ok ? 'ok' : onFree.resume.error.code, create: onFree.create.ok ? 'ok' : onFree.create.error.code, subs: await subAccounts(h) }).toEqual({
        resume: 'invalid_input',
        create: 'invalid_input',
        subs: { open: ['Birch'], paused: ['Acme', 'Cedar', 'Delta'], deleted: [] },
      });
      ok(await call(h, OWNER, null, 'billing.plan.change', { planId: STUDIO }), 'Free to Studio again (a start, charged at once: the trial is used)');
      const resumed = [];
      for (const id of [acmeOf(h), cedar, ids['Delta'] ?? '']) resumed.push(said(await call(h, OWNER, null, 'clients.resume', { id })));
      const fifth = await call(h, OWNER, null, 'clients.create', { name: 'Fifth', timeZone: 'America/New_York' });
      expect({ resumed, fifth: fifth.ok ? 'ok' : fifth.error.code, open: (await subAccounts(h)).open }).toEqual({ resumed: ['ok', 'ok', 'ok'], fifth: 'invalid_input', open: ['Acme', 'Birch', 'Cedar', 'Delta'] });
    });
  });

  it('two moves to Free at once, keeping different Sub-accounts: one keeps its pick and the other changes nothing, leaving exactly 1 open', async () => {
    await withHarness(async (h) => {
      await onPlan(h, AGENCY);
      await addClients(h, ['Delta', 'Echo']);
      const birch = h.world.subAccount('Birch').id;
      const outs = await Promise.all([toFree(h, [acmeOf(h)]), toFree(h, [birch])]);
      const subs = await subAccounts(h);
      expect({ outs: outs.map((o) => (o.ok ? 'ok' : o.error.code)), plan: (await billing(h)).plan?.id, open: subs.open.length, kept: ['Acme', 'Birch'].includes(subs.open[0] ?? ''), deleted: subs.deleted }).toEqual({
        outs: ['ok', 'ok'],
        plan: FREE,
        open: 1,
        kept: true,
        deleted: [],
      });
    });
  });

  it('a move to Free and a move to Studio at once: the Plan it ends on never has more open than it allows, and none is deleted', async () => {
    await withHarness(async (h) => {
      await onPlan(h, AGENCY);
      const ids = await addClients(h, ['Delta', 'Echo']);
      const four = [acmeOf(h), h.world.subAccount('Birch').id, h.world.subAccount('Cedar').id, ids['Delta'] ?? ''];
      const outs = await Promise.all([toFree(h, [acmeOf(h)]), call(h, OWNER, null, 'billing.plan.change', { planId: STUDIO, keepActive: four })]);
      const b = await billing(h);
      const subs = await subAccounts(h);
      const limit = b.plan?.id === FREE ? 1 : b.plan?.id === STUDIO ? 4 : null;
      expect({ fits: limit !== null && subs.open.length <= limit, deleted: subs.deleted, total: subs.open.length + subs.paused.length }, `${outs.map(said).join(' | ')}; on ${b.plan?.id} with ${subs.open.join(', ')} open`).toEqual({ fits: true, deleted: [], total: 5 });
    });
  });
});
