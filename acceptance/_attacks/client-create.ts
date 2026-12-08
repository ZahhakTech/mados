// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { accountId, brandId, harborPay, owner, plan, subId } from '../_support/account.ts';
import { bay } from '../_support/brands.ts';
import { ACME_ADMIN, HARBOR_ADMIN, OWNER, accountScope, usd, withoutRight } from '../_support/money.ts';
import { entries } from '../_support/steps.ts';

type Money = { amountMicros: number; currency: string };
type Subscription = { id: string; subAccountId: string; clientPlanId: string; status: string; price: Money; seats: number | null; paymentAccountId: string; coupon: unknown };
type Seats = { clientPlanId: string | null; subscription: Subscription | null };
type Made = { id: string; name: string; clientPlanId: string | null; paymentRequestUrl?: string | null };
type Details = { phone: string | null; website: string | null; email: string | null; contactName: string | null };
type Address = { lines: string[]; city: string; region?: string | null; postalCode?: string | null; country: string };
type Got = Details & { id: string; name: string; clientPlanId: string | null; address: Address | null; deletedAt: string | null; locked: string[] };
type Listed = { id: string; clientPlanId: string | null; deletedAt: string | null; billing: { state: string; clientPlanId: string | null; planName: string | null } | null };

const tag = (): string => Math.random().toString(36).slice(2, 7);
const LONDON = { timeZone: 'Europe/London' } as const;

const said = (outcome: Outcome): { code: string; paths: string[]; message: string } =>
  outcome.ok ? { code: 'ok', paths: [], message: '' } : { code: outcome.error.code, paths: (outcome.error.fields ?? []).map((f) => f.path), message: `${outcome.error.message} ${(outcome.error.fields ?? []).map((f) => f.message).join(' ')}` };

const detailsOf = (g: Details): Details => ({ phone: g.phone, website: g.website, email: g.email, contactName: g.contactName });

const get = async (h: Harness, expect: Expect, id: string, d: Driver = owner(h)): Promise<Got> => expect.done<Got>(await d.call('clients.get', { id }), 'reading the Sub-account');

async function listed(h: Harness, expect: Expect, id: string): Promise<Listed | null> {
  for (const trash of [false, true]) {
    let cursor: string | undefined;
    for (;;) {
      const page = expect.done<{ clients: Listed[]; cursor: string | null }>(await owner(h).call('clients.list', { limit: 200, ...(trash ? { trash } : {}), ...(cursor ? { cursor } : {}) }), 'the client list');
      const found = page.clients.find((c) => c.id === id);
      if (found) return found;
      if (!page.cursor) break;
      cursor = page.cursor;
    }
  }
  return null;
}

const seatsOf = async (h: Harness, expect: Expect, subAccountId: string): Promise<Seats> => expect.done<Seats>(await owner(h).call('client-plans.seats.get', { subAccountId }), 'its plan');

const n = async (h: Harness, sql: string, values: unknown[]): Promise<number> => (await h.pools.migrator.query<{ n: number }>(sql, values)).rows[0]?.n ?? -1;

async function held(h: Harness): Promise<{ clients: number; trashed: number; subscriptions: number; pages: number }> {
  const a = accountId(h, 'Harbor');
  return {
    clients: await n(h, 'SELECT count(*)::int AS n FROM sub_accounts WHERE account_id = $1', [a]),
    trashed: await n(h, 'SELECT count(*)::int AS n FROM client_settings WHERE account_id = $1 AND deleted_at IS NOT NULL', [a]),
    subscriptions: await n(h, 'SELECT count(*)::int AS n FROM plan_subscriptions WHERE account_id = $1', [a]),
    pages: h.fakes.payments.subscriptions.size,
  };
}

const pages = (h: Harness, subscriptionId: string): string[] => [...h.fakes.payments.subscriptions.values()].filter((s) => s.reference.id === subscriptionId).map((s) => s.ended ?? 'runs');

const statusOf = async (h: Harness, subscriptionId: string): Promise<string | null> =>
  (await h.pools.migrator.query<{ status: string }>('SELECT status FROM plan_subscriptions WHERE id = $1', [subscriptionId])).rows[0]?.status ?? null;

const familyPractice = (h: Harness, expect: Expect) => plan(h, expect, `Family Practice ${tag()}`, { price: usd(79), seats: 4 });

async function bayPlan(h: Harness, expect: Expect): Promise<{ id: string; brandId: string }> {
  const b = await bay(h, expect);
  const made = expect.done<{ id: string }>(await owner(h).call('client-plans.create', { brandId: b.id, name: `Coastal Care ${tag()}`, price: usd(59), interval: 'month' }), "a Client plan of 'Bay'");
  return { id: made.id, brandId: b.id };
}

async function attempt(h: Harness, d: Driver, input: Record<string, unknown>): Promise<{ code: string; paths: string[]; message: string; left: { clients: number; trashed: number; subscriptions: number; pages: number }; named: number }> {
  const before = await held(h);
  const outcome = await d.call('clients.create', input);
  const after = await held(h);
  return {
    ...said(outcome),
    left: { clients: after.clients - before.clients, trashed: after.trashed - before.trashed, subscriptions: after.subscriptions - before.subscriptions, pages: after.pages - before.pages },
    named: await n(h, 'SELECT count(*)::int AS n FROM sub_accounts WHERE name = $1', [String(input['name'])]),
  };
}

const DANA: Details = { phone: '+14155550123', website: 'https://lakesidephysio.example', email: 'dana.whitfield@lakesidephysio.example', contactName: 'Dana Whitfield' };
const QUAY: Address = { lines: ['14 Quay Street'], city: 'Bristol', postalCode: 'BS1 4DJ', country: 'GB' };

async function lakeside(h: Harness, expect: Expect, extra: Record<string, unknown> = {}): Promise<Made> {
  return expect.done<Made>(await owner(h).call('clients.create', { name: `Lakeside Physio ${tag()}`, ...LONDON, brandId: brandId(h), ...extra }), 'a new client');
}

const logged = async (h: Harness, id: string): Promise<number> => (await entries(h, id)).length;

const settle = async (h: Harness): Promise<void> => {
  await h.dispatch?.settle();
};

const invitations = (h: Harness): Promise<number> => n(h, "SELECT count(*)::int AS n FROM platform_objects WHERE kind = 'invitation'", []);

const checks: AttackChecks = {
  async 'a Sub-account created on a Client plan, beside one assigned to it'({ h, expect }) {
    const p = await familyPractice(h, expect);
    const made = await lakeside(h, expect, { clientPlanId: p.id });
    const seats = await seatsOf(h, expect, made.id);
    const sub = seats.subscription;
    const row = await listed(h, expect, made.id);
    const about = await entries(h, made.id);
    const aboutSub = sub ? await entries(h, sub.id) : [];
    const other = await lakeside(h, expect);
    const assigned = expect.done<{ subscription: Subscription; paymentRequestUrl: string }>(await owner(h).call('client-plans.assign', { subAccountId: other.id, clientPlanId: p.id }), 'assigning the plan to another');
    const terms = (s: Subscription | null) => (s ? { status: s.status, clientPlanId: s.clientPlanId, price: s.price, seats: s.seats, coupon: s.coupon, paymentAccountId: s.paymentAccountId } : null);
    return {
      planId: p.id,
      plan: { price: p.price, seats: p.seats },
      answered: { clientPlanId: made.clientPlanId, page: typeof made.paymentRequestUrl === 'string' && /^https?:\/\//.test(made.paymentRequestUrl) },
      samePageHost: typeof made.paymentRequestUrl === 'string' && new URL(made.paymentRequestUrl).host === new URL(assigned.paymentRequestUrl).host,
      read: (await get(h, expect, made.id)).clientPlanId,
      listed: row ? { clientPlanId: row.clientPlanId, billing: row.billing ? { state: row.billing.state, clientPlanId: row.billing.clientPlanId } : null } : null,
      subscription: terms(sub),
      assigned: terms(assigned.subscription),
      atProvider: sub ? pages(h, sub.id) : [],
      entries: about.map((e) => ({ action: e.action, lines: e.lines.map((l) => (l.recordId === made.id ? 'the Sub-account' : l.recordId === sub?.id ? 'its subscription' : 'another')).sort() })),
      subscriptionEntries: aboutSub.map((e) => e.action),
      oneEntry: about.length === 1 && aboutSub.length === 1 && about[0]?.id === aboutSub[0]?.id,
    };
  },

  async 'a Sub-account created on no plan'({ h, expect }) {
    const made = await lakeside(h, expect);
    return { has: 'paymentRequestUrl' in made, paymentRequestUrl: made.paymentRequestUrl ?? null, clientPlanId: made.clientPlanId };
  },

  async "a creation on a plan by a Role that lacks edit in Client plans"({ h, expect }) {
    const p = await familyPractice(h, expect);
    return withoutRight(h, 'client-plans', 'edit', async () => {
      const sam = accountScope(h, 'Sam');
      const onPlan = await attempt(h, sam, { name: `Lakeside Physio ${tag()}`, ...LONDON, brandId: brandId(h), clientPlanId: p.id });
      const plain = await sam.call('clients.create', { name: `Lakeside Physio ${tag()}`, ...LONDON, brandId: brandId(h) });
      return { onPlan, withoutPlan: said(plain).code };
    });
  },

  async "a creation on a plan whose Brand has no Payment account"({ h, expect }) {
    await harborPay(h, expect);
    const p = await bayPlan(h, expect);
    return attempt(h, owner(h), { name: `Harbourside Dental ${tag()}`, ...LONDON, brandId: p.brandId, clientPlanId: p.id });
  },

  async "a creation on a plan whose provider runs no subscription page"({ h, expect }) {
    const p = await familyPractice(h, expect);
    return attempt(h, owner(h), { name: `Harbourside Dental ${tag()}`, ...LONDON, brandId: brandId(h), clientPlanId: p.id });
  },

  async "a creation on another Brand's plan, and on a plan that does not exist"({ h, expect }) {
    await harborPay(h, expect);
    const p = await bayPlan(h, expect);
    const input = () => ({ name: `Harbourside Dental ${tag()}`, ...LONDON, brandId: brandId(h) });
    return {
      anotherBrands: await attempt(h, owner(h), { ...input(), clientPlanId: p.id }),
      unknown: await attempt(h, owner(h), { ...input(), clientPlanId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }),
    };
  },

  async 'a coupon on create, and on client-plans.assign afterwards'({ h, expect }) {
    const p = await familyPractice(h, expect);
    expect.done(await owner(h).call('client-plans.coupons.create', { clientPlanId: p.id, code: 'WELCOME20', percentOff: 20 }), "adding the coupon 'WELCOME20'");
    const onCreate = await attempt(h, owner(h), { name: `Lakeside Physio ${tag()}`, ...LONDON, brandId: brandId(h), clientPlanId: p.id, couponCode: 'WELCOME20' });
    const made = await lakeside(h, expect);
    const assigned = await owner(h).call('client-plans.assign', { subAccountId: made.id, clientPlanId: p.id, couponCode: 'WELCOME20' });
    const sub = assigned.ok ? (assigned.data as { subscription: Subscription }).subscription : null;
    return { onCreate: { code: onCreate.code, left: onCreate.left }, assigned: said(assigned).code, price: sub?.price.amountMicros ?? null, coupon: sub?.coupon ?? null };
  },

  async "a Connected assistant's creation on a plan"({ h, expect }) {
    const p = await familyPractice(h, expect);
    const assistant = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const input = { name: `Lakeside Physio ${tag()}`, ...LONDON, brandId: brandId(h), clientPlanId: p.id };
    const before = await held(h);
    const first = await assistant.call('clients.create', input);
    const after = await held(h);
    const assignAlone = said(await assistant.call('client-plans.assign', { subAccountId: (await lakeside(h, expect)).id, clientPlanId: p.id })).code;
    const asked = { assignAlone, code: said(first).code, left: { clients: after.clients - before.clients, subscriptions: after.subscriptions - before.subscriptions, pages: after.pages - before.pages } };
    const named = () => n(h, 'SELECT count(*)::int AS n FROM sub_accounts WHERE name = $1', [input.name]);
    const state = async (made: Made) => ({ clientPlanId: made.clientPlanId, subscription: (await seatsOf(h, expect, made.id)).subscription?.status ?? null, by: (await entries(h, made.id)).map((e) => e.principalKind) });
    if (first.ok) return { planId: p.id, asked, waited: false, approved: null, named: await named(), made: await state(first.data as Made) };
    const approvalId = first.error.approval?.id;
    if (first.error.code !== 'approval_required' || !approvalId) return { planId: p.id, asked, waited: false, approved: null, named: await named(), made: null };
    const waiting = expect.done<{ status: string }>(await assistant.call('approvals.get', { id: approvalId }), 'reading the approval').status;
    const decided = await accountScope(h, HARBOR_ADMIN).call('approvals.decide', { id: approvalId, decision: 'approve' });
    const again = await assistant.call('clients.create', input, { approvalId });
    return { planId: p.id, asked, waited: true, waiting, decided: said(decided).code, approved: said(again).code, named: await named(), made: again.ok ? await state(again.data as Made) : null };
  },

  async 'a plain assignment undone'({ h, expect }) {
    const p = await familyPractice(h, expect);
    const made = await lakeside(h, expect, {});
    const assigned = expect.done<{ subscription: { id: string } }>(await owner(h).call('client-plans.assign', { subAccountId: made.id, clientPlanId: p.id }), 'putting it on the plan');
    const subId = assigned.subscription.id;
    const point = async () => ({ subscription: await statusOf(h, subId), atProvider: pages(h, subId), plan: (await get(h, expect, made.id)).clientPlanId });
    const before = await point();
    const entry = (await entries(h, subId)).at(-1);
    const undo = await owner(h).call('activity-log.undo', { entryId: entry?.id ?? '' });
    return { planId: p.id, before, undo: said(undo).code, after: await point() };
  },

  async 'a creation on a plan undone, then done again'({ h, expect }) {
    const p = await familyPractice(h, expect);
    const made = await lakeside(h, expect, { clientPlanId: p.id });
    const sub = (await seatsOf(h, expect, made.id)).subscription;
    if (!sub) return { created: null };
    const point = async () => ({ trashed: (await listed(h, expect, made.id))?.deletedAt != null, subscription: await statusOf(h, sub.id), atProvider: pages(h, sub.id), plan: (await get(h, expect, made.id).catch(() => null))?.clientPlanId ?? null });
    const created = await point();
    const entry = (await entries(h, made.id)).at(-1);
    const undo = await owner(h).call('activity-log.undo', { entryId: entry?.id ?? '' });
    const undone = await point();
    const undoEntry = undo.ok ? (undo.data as { entryId: string; undoOf: string; conflicts: { recordId: string; reason: string }[] }) : null;
    const redo = undoEntry ? await owner(h).call('activity-log.undo', { entryId: undoEntry.entryId }) : null;
    const conflictsOf = (o: Outcome | null) => (o?.ok ? (o.data as { conflicts: { recordId: string; reason: string }[] }).conflicts.map((c) => `${c.recordId === sub.id ? 'its subscription' : c.recordId === made.id ? 'the Sub-account' : 'another'}: ${c.reason}`) : []);
    return { planId: p.id, created, undo: said(undo).code, undoConflicts: conflictsOf(undo), undoOf: undoEntry?.undoOf === entry?.id, undone, redo: redo ? said(redo) : null, redoConflicts: conflictsOf(redo), redone: await point() };
  },

  async 'a Sub-account created with its contact details: what is kept and what is sent'({ h, expect }) {
    const p = await familyPractice(h, expect);
    const out: Record<string, unknown> = { dispatcher: h.dispatch !== null };
    for (const [what, extra] of [['on no plan', {}], ['on a plan', { clientPlanId: p.id }]] as const) {
      const email = `dana.whitfield.${tag()}@lakesidephysio.example`;
      await settle(h);
      const before = { emails: h.fakes.email.sent.length, texts: h.fakes.sms.sent.length, invitations: await invitations(h) };
      const made = await lakeside(h, expect, { ...DANA, email, address: QUAY, ...extra });
      await settle(h);
      const got = await get(h, expect, made.id);
      out[what] = {
        kept: { ...detailsOf(got), address: got.address } satisfies Details & { address: Address | null },
        given: { ...DANA, email, address: QUAY },
        sent: { emails: h.fakes.email.sent.length - before.emails, texts: h.fakes.sms.sent.length - before.texts, invitations: (await invitations(h)) - before.invitations },
        toTheAddress: h.fakes.email.sent.filter((m) => JSON.stringify(m).includes(email)).length,
      };
    }
    return out;
  },

  async 'malformed contact details on create and on update'({ h, expect }) {
    const bad: [keyof Details, string][] = [
      ['phone', '4155550123'],
      ['phone', '+1 415 555 0123'],
      ['phone', '+0155550123'],
      ['phone', '+1415555012345678'],
      ['phone', '+14155'],
      ['phone', 'ring the front desk'],
      ['website', 'lakesidephysio.example'],
      ['website', 'ftp://lakesidephysio.example'],
      ['website', 'javascript:alert(1)'],
      ['website', 'mailto:dana@lakesidephysio.example'],
      ['website', 'our website'],
      ['email', 'dana.whitfield'],
      ['email', 'dana.whitfield@'],
      ['email', '@lakesidephysio.example'],
      ['email', 'dana whitfield@lakesidephysio.example'],
      ['contactName', ''],
      ['contactName', '   '],
      ['contactName', 'D'.repeat(201)],
    ];
    const existing = await lakeside(h, expect, DANA);
    const before = await held(h);
    const rows: { field: string; value: string; create: string; createAt: boolean; update: string; updateAt: boolean }[] = [];
    for (const [field, value] of bad) {
      const created = said(await owner(h).call('clients.create', { name: `Harbourside Dental ${tag()}`, ...LONDON, brandId: brandId(h), [field]: value }));
      const updated = said(await owner(h).call('clients.update', { id: existing.id, [field]: value }));
      rows.push({ field, value: value.length > 40 ? `${value.length} characters` : value, create: created.code, createAt: created.paths.includes(field), update: updated.code, updateAt: updated.paths.includes(field) });
    }
    const after = await held(h);
    const kept = detailsOf(await get(h, expect, existing.id));
    const longest = said(await owner(h).call('clients.update', { id: existing.id, contactName: 'D'.repeat(200) }));
    const longestKept = (await get(h, expect, existing.id)).contactName?.length ?? null;
    const spaced = said(await owner(h).call('clients.update', { id: existing.id, contactName: '  Dana Whitfield  ' }));
    return { rows, made: after.clients - before.clients, kept, longest: longest.code, longestKept, spaced: spaced.code, spacedKept: (await get(h, expect, existing.id)).contactName };
  },

  async 'null clears a contact detail and an absent one is left'({ h, expect }) {
    const made = await lakeside(h, expect, DANA);
    const points: { after: string; details: Details; logged: number }[] = [];
    const step = async (after: string, input: Record<string, unknown>) => {
      const count = await logged(h, made.id);
      expect.done(await owner(h).call('clients.update', { id: made.id, ...input }), after);
      points.push({ after, details: detailsOf(await get(h, expect, made.id)), logged: (await logged(h, made.id)) - count });
    };
    await step('the phone sent as null', { phone: null });
    await step('the website alone changed', { website: 'http://lakeside-physio.example/contact' });
    await step('all four sent as null', { phone: null, website: null, email: null, contactName: null });
    return { created: DANA, points };
  },

  async 'an update that changes nothing'({ h, expect }) {
    const made = await lakeside(h, expect, { ...DANA, address: QUAY });
    const bare = await lakeside(h, expect);
    const out: Record<string, { code: string; logged: number }> = {};
    const step = async (what: string, id: string, input: Record<string, unknown>) => {
      const count = await logged(h, id);
      const outcome = await owner(h).call('clients.update', { id, ...input });
      out[what] = { code: said(outcome).code, logged: (await logged(h, id)) - count };
    };
    await step('the same details again', made.id, { ...DANA });
    await step('the same address again', made.id, { address: QUAY });
    await step('its id alone', made.id, {});
    await step('its contactName with spaces around it', made.id, { contactName: ` ${DANA.contactName} ` });
    await step('null for a detail it does not hold', bare.id, { phone: null, website: null, email: null, contactName: null });
    return { out, kept: detailsOf(await get(h, expect, made.id)) };
  },

  async "an update of the contact details undone"({ h, expect }) {
    const made = await lakeside(h, expect);
    const other: Details = { phone: '+442079460321', website: 'https://www.lakeside-physio.example', email: 'frontdesk@lakesidephysio.example', contactName: 'Marcus Oyelaran' };
    expect.done(await owner(h).call('clients.update', { id: made.id, ...DANA }), 'its first details');
    const first = (await entries(h, made.id)).at(-1);
    expect.done(await owner(h).call('clients.update', { id: made.id, ...other }), 'other details');
    const second = (await entries(h, made.id)).at(-1);
    const line = JSON.stringify(second?.lines.find((l) => l.recordId === made.id) ?? null);
    const holds = { before: Object.values(DANA).every((v) => v !== null && line.split('"after"')[0]?.includes(v)), after: Object.values(other).every((v) => v !== null && line.split('"after"')[1]?.includes(v)) };
    const undoSecond = await owner(h).call('activity-log.undo', { entryId: second?.id ?? '' });
    const afterSecond = detailsOf(await get(h, expect, made.id));
    const undoFirst = await owner(h).call('activity-log.undo', { entryId: first?.id ?? '' });
    return { first: DANA, holds, undoSecond: said(undoSecond).code, afterSecond, undoFirst: said(undoFirst).code, afterFirst: detailsOf(await get(h, expect, made.id)) };
  },

  async 'an entry logged before the contact details existed, undone'({ h, expect }) {
    const made = await lakeside(h, expect, DANA);
    expect.done(await owner(h).call('clients.update', { id: made.id, name: `${made.name} Clinic` }), 'renaming it');
    const rename = (await entries(h, made.id)).at(-1);
    let rewritten = 0;
    try {
      rewritten = (await h.pools.migrator.query("UPDATE activity_log_lines SET before = before - 'contact' WHERE entry_id = $1 AND record_id = $2 AND before ? 'contact'", [rename?.id, made.id])).rowCount ?? 0;
    } catch (error) {
      return { rewritten: `refused: ${error instanceof Error ? error.message : String(error)}` };
    }
    const undo = await owner(h).call('activity-log.undo', { entryId: rename?.id ?? '' });
    const got = await get(h, expect, made.id);
    return { rewritten, undo: said(undo), named: got.name === made.name, details: detailsOf(got) };
  },

  async "Acme's own Admin changes its contact details under a locked address"({ h, expect }) {
    const id = subId(h, 'Acme');
    const admin = h.as(ACME_ADMIN, { subAccount: 'Acme' }).driver('rest');
    const before = await get(h, expect, id);
    expect.done(await owner(h).call('clients.update', { id, address: QUAY }), "Harbor sets Acme's address");
    expect.done(await owner(h).call('clients.settings.lock', { id, settings: ['address'], locked: true }), "Harbor locks Acme's address");
    try {
      const details = await admin.call('clients.update', { id, ...DANA });
      const own = await admin.call('clients.get', { id });
      const address = await admin.call('clients.update', { id, address: { lines: ['2 Canal Wharf'], city: 'Leeds', country: 'GB' } });
      const both = await admin.call('clients.update', { id, phone: '+442079460999', address: { lines: ['2 Canal Wharf'], city: 'Leeds', country: 'GB' } });
      const cleared = await admin.call('clients.update', { id, website: null });
      const now = await get(h, expect, id);
      const entry = (await entries(h, id)).filter((e) => e.action === 'clients.update').at(-1);
      return {
        locked: now.locked,
        details: said(details).code,
        readInside: own.ok ? detailsOf(own.data as Details) : said(own).code,
        address: said(address),
        both: said(both).code,
        cleared: said(cleared).code,
        kept: { ...detailsOf(now), address: now.address },
        by: entry ? { kind: entry.principalKind, admin: entry.principalId === h.world.user(ACME_ADMIN).id } : null,
      };
    } finally {
      expect.done(await owner(h).call('clients.settings.lock', { id, settings: ['address'], locked: false }), 'unlocking it');
      expect.done(await owner(h).call('clients.update', { id, phone: before.phone, website: before.website, email: before.email, contactName: before.contactName, ...(before.address ? { address: before.address } : {}) }), 'putting Acme back');
    }
  },
};

export default checks;
