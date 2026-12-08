// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { mark, promptsSince, script } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { OWNER, accountScope } from '../_support/money.ts';
import { ReplySuggest } from '../contracts/reputation-ai.ts';
import { schedule } from '../marketing/ad-levels-support.ts';
import { A, adAccount, micros } from '../marketing/ads-support.ts';
import { ADMIN, M, SAM, ada, connectSite, done, leftAndRead, number, rest, visitor } from '../reputation/helpers.ts';
import { CollectorMake, CollectorOpen, RepSettingsUpdate, ReviewAdd, SummaryRefresh, anyone } from '../reputation/support-b.ts';

const KEY = 'general.business-name';

export interface Refusal {
  code: string;
  message: string;
  paths: string[];
}
export interface Setting {
  value: unknown;
  source: string;
  locked: boolean;
}

const refusal = (outcome: Outcome): Refusal | null =>
  outcome.ok ? null : { code: outcome.error.code, message: outcome.error.message, paths: (outcome.error.fields ?? []).map((f) => f.path) };

const subId = (h: Harness, name: string): string => h.world.subAccount(name).id;
const adminOf = (h: Harness, subAccount: string): Driver => rest(h, `${subAccount} Admin`, subAccount);

async function nameOf(h: Harness, expect: Expect, subAccount: string): Promise<string> {
  return expect.done<{ name: string }>(await accountScope(h, OWNER).call('clients.get', { id: subId(h, subAccount) }), `reading ${subAccount}'s name`).name;
}

async function settingAs(expect: Expect, d: Driver, what: string): Promise<Setting> {
  const read = expect.done<Setting>(await d.call('settings.get', { key: KEY }), what);
  return { value: read.value, source: read.source, locked: read.locked };
}

async function renamed(h: Harness, expect: Expect, subAccount: string, name: string): Promise<void> {
  expect.done(await adminOf(h, subAccount).call('clients.update', { id: subId(h, subAccount), name }), `${subAccount}'s Admin saving the business name ${name}`);
}

async function nameEntries(h: Harness, subAccount: string): Promise<number> {
  const id = subId(h, subAccount);
  const { rows } = await h.pools.migrator.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM activity_log e
      WHERE e.account_id = $2
        AND (EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $1)
          OR (e.sub_account_id = $1 AND e.action IN ('clients.update', 'settings.general.set')))`,
    [id, h.world.subAccount(subAccount).accountId],
  );
  return rows[0]?.n ?? 0;
}

async function pushed(h: Harness, expect: Expect, pushId: string, names: readonly string[]) {
  const until = Date.now() + 60_000;
  for (;;) {
    const push = expect.done<{ status: string; results: { subAccountId: string; status: string; reason: string | null }[] }>(await accountScope(h, OWNER).call('shared-items.pushes.get', { id: pushId }), 'reading the push');
    if (push.status !== 'running') {
      const results: Record<string, { status: string; reason: string | null } | null> = {};
      for (const name of names) {
        const found = push.results.find((r) => r.subAccountId === subId(h, name));
        results[name] = found ? { status: found.status, reason: found.reason } : null;
      }
      return { status: push.status, results };
    }
    if (Date.now() > until) throw new Error('timed out waiting for the push');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function generalItem(h: Harness, expect: Expect, key: string, name: string, value: string, linkTo: readonly string[]): Promise<string> {
  const owner = accountScope(h, OWNER);
  const item = expect.done<{ id: string }>(await owner.call('shared-items.create', { kind: 'setting', key, name, definition: { value } }), `Harbor's ${name} as a Shared item`);
  expect.done(await owner.call('shared-items.link', { id: item.id, subAccountIds: linkTo.map((s) => subId(h, s)) }), `linking ${name} to ${linkTo.join(' and ')}`);
  return item.id;
}

const RECEIVERS = ['Birch', 'Cedar'] as const;

const checks: AttackChecks = {
  async 'the suggested reply after a rename'({ h, expect }) {
    const name = 'Lakeside Physio';
    await funded(h, expect);
    const connected = await connectSite(h, expect, { name: 'A clinic on Fake Reviews' });
    const review = await leftAndRead(h, expect, connected, { rating: 2, body: 'Waited forty minutes past my appointment time.', author: 'Owen' });
    await renamed(h, expect, 'Acme', name);
    const at = mark(h);
    script(h, [{ text: 'We are sorry about the wait, Owen. Thank you for telling us; please get in touch so we can put it right.' }]);
    const out = await done(expect, rest(h, ADMIN), ReplySuggest, { id: review.id }, 'having AI suggest a reply');
    return { name, prompt: promptsSince(h, at), draft: out.replyDraft };
  },

  async "the reviews' AI summary after a rename"({ h, expect }) {
    const name = 'Marlow Street Bakery';
    await funded(h, expect);
    await done(expect, rest(h, ADMIN), RepSettingsUpdate, { reviewsSummary: true }, 'turning the summary on');
    await done(expect, rest(h, SAM), ReviewAdd, { rating: 5, body: 'Warm bread every morning and a friendly word at the counter.', author: 'Priya' }, 'adding a review from a comment card');
    await renamed(h, expect, 'Acme', name);
    const at = mark(h);
    script(h, [{ text: 'Customers praise the fresh bread and the friendly service at the counter.' }]);
    const out = await done(expect, rest(h, ADMIN), SummaryRefresh, {}, 'asking for a fresh summary');
    return { name, prompt: promptsSince(h, at), summary: out.summary };
  },

  async 'a Video collector made after a rename'({ h, expect }) {
    const name = 'Fernhill Veterinary';
    await renamed(h, expect, 'Acme', name);
    const made = await done(expect, rest(h, ADMIN), CollectorMake, { name: 'Happy pet owners' }, 'making a Video collector');
    const slug = decodeURIComponent(new URL(made.url).pathname.split('/').filter(Boolean).at(-1) ?? '');
    const page = await done(expect, anyone(h), CollectorOpen, { collector: slug }, 'a visitor opening its link');
    return { name, statement: made.statement, consentWording: made.consentWording, page: { businessName: page.businessName, statement: page.statement, consentWording: page.consentWording } };
  },

  async 'a video testimonial asked for after a rename'({ h, expect }) {
    const name = 'Orchard Lane Dental';
    await number(h, expect);
    const contact = await ada(h, expect);
    await renamed(h, expect, 'Acme', name);
    const out = await done(expect, rest(h, SAM), M.TestimonialRequest, { contactId: contact.id }, 'sending Ada a testimonial link');
    const token = decodeURIComponent(new URL(out.url).pathname.split('/').filter(Boolean).at(-1) ?? '');
    const kept = await done(expect, rest(h, SAM), M.TestimonialGet, { id: out.testimonial.id }, 'reading the testimonial');
    const page = await done(expect, visitor(h), M.TestimonialOpen, { testimonial: token }, 'Ada opening her link');
    return { name, statement: kept.statement, page: { businessName: page.businessName, statement: page.statement } };
  },

  async 'an ad drafted after a rename'({ h, expect }) {
    const name = 'Whitcombe Cycles';
    await funded(h, expect);
    const { account } = await adAccount(h, expect);
    await renamed(h, expect, 'Acme', name);
    const creative = { headline: 'Spring tune-up for any bike', text: 'Book a spring tune-up for your bike this month.' };
    const at = mark(h);
    script(h, [{ text: JSON.stringify({ name: 'Spring tune-up', picture: 'A mechanic truing a wheel in a bright workshop', creatives: { feed: creative, stories: creative } }) }]);
    const ad = await done(
      expect,
      rest(h, SAM),
      A.AdCampaignDraft,
      { adAccountId: account.id, objective: 'traffic', budget: { kind: 'daily' as const, amountMicros: micros(20) }, ...schedule(h), offer: 'Spring tune-up for any bike this month', link: 'https://acme.example/tune-up', picture: false },
      'drafting an ad with AI',
    );
    return { name, prompt: promptsSince(h, at), adId: ad.id };
  },

  async "the Setting read in a Sub-account"({ h, expect }) {
    return { client: await nameOf(h, expect, 'Birch'), setting: await settingAs(expect, adminOf(h, 'Birch'), "Birch's Admin reading the business name") };
  },

  async 'the Setting set in a Sub-account, then set to the same name'({ h, expect }) {
    const name = 'Alder Row Physio';
    const admin = adminOf(h, 'Birch');
    const before = { client: await nameOf(h, expect, 'Birch'), entries: await nameEntries(h, 'Birch') };
    const first = await admin.call('settings.general.set', { key: KEY, value: name });
    const set = { refusal: refusal(first), answer: first.ok ? (first.data as Setting & { key: string }) : null, client: await nameOf(h, expect, 'Birch'), setting: await settingAs(expect, admin, 'reading it back'), entries: await nameEntries(h, 'Birch') };
    const second = await admin.call('settings.general.set', { key: KEY, value: name });
    const again = { refusal: refusal(second), answer: second.ok ? (second.data as Setting & { key: string }) : null, client: await nameOf(h, expect, 'Birch'), entries: await nameEntries(h, 'Birch') };
    return { name, before, set, again };
  },

  async 'the Setting set to an empty name'({ h, expect }) {
    const admin = adminOf(h, 'Birch');
    const before = await nameOf(h, expect, 'Birch');
    const empty = refusal(await admin.call('settings.general.set', { key: KEY, value: '' }));
    const spaces = refusal(await admin.call('settings.general.set', { key: KEY, value: '   ' }));
    return { before, empty, spaces, after: await nameOf(h, expect, 'Birch'), setting: await settingAs(expect, admin, 'reading it after') };
  },

  async "the Setting set while the Account locked the name"({ h, expect }) {
    const owner = accountScope(h, OWNER);
    const admin = adminOf(h, 'Cedar');
    const id = subId(h, 'Cedar');
    const before = await nameOf(h, expect, 'Cedar');
    expect.done(await owner.call('clients.settings.lock', { id, settings: ['name'], locked: true }), "Harbor locking Cedar's name");
    try {
      const throughSetting = refusal(await admin.call('settings.general.set', { key: KEY, value: 'Cedar Court Opticians' }));
      const throughClient = refusal(await admin.call('clients.update', { id, name: 'Cedar Court Opticians' }));
      return { before, throughSetting, throughClient, setting: await settingAs(expect, admin, 'reading it while locked'), after: await nameOf(h, expect, 'Cedar') };
    } finally {
      expect.done(await owner.call('clients.settings.lock', { id, settings: ['name'], locked: false }), "Harbor lifting the lock on Cedar's name");
    }
  },

  async 'the Setting set at Account scope'({ h, expect }) {
    const owner = accountScope(h, OWNER);
    const clients = ['Acme', 'Birch', 'Cedar'] as const;
    const names = async () => Object.fromEntries(await Promise.all(clients.map(async (c) => [c, await nameOf(h, expect, c)] as const)));
    const value = 'Harbor Head Office';
    const before = await names();
    const set = await owner.call('settings.general.set', { key: KEY, value });
    const account = await settingAs(expect, owner, 'the Owner reading it at Account scope');
    const birch = await settingAs(expect, adminOf(h, 'Birch'), "Birch's Admin reading Birch's");
    const after = await names();
    const cleared = await owner.call('settings.general.set', { key: KEY, value: '' });
    return { value, set: refusal(set), answer: set.ok ? (set.data as Setting) : null, account, birch, before, after, cleared: refusal(cleared), accountAfter: await settingAs(expect, owner, 'the Owner reading it once cleared') };
  },

  async 'a new Shared item of the business name'({ h }) {
    const owner = accountScope(h, OWNER);
    const made = await owner.call('shared-items.create', { kind: 'setting', key: KEY, name: 'Business name', definition: { value: 'Harbor Clients' } });
    const { rows } = await h.pools.migrator.query<{ n: number }>(`SELECT count(*)::int AS n FROM shared_items WHERE account_id = $1 AND setting_key = $2`, [h.world.account('Harbor').id, KEY]);
    return { refusal: refusal(made), held: rows[0]?.n ?? 0 };
  },

  async "an older Shared item of the business name, pushed with the Account's other general settings"({ h, expect }) {
    const owner = accountScope(h, OWNER);
    const accountId = h.world.account('Harbor').id;
    const state = async () => {
      const out: Record<string, { client: string; setting: Setting; entries: number }> = {};
      for (const s of RECEIVERS) out[s] = { client: await nameOf(h, expect, s), setting: await settingAs(expect, adminOf(h, s), `${s}'s Admin reading the business name`), entries: await nameEntries(h, s) };
      return out;
    };
    const before = await state();

    const item = expect.done<{ id: string }>(await owner.call('shared-items.create', { kind: 'setting', key: 'general.number-format', name: 'Business name', definition: { value: 'en' } }), 'an item to rewrite');
    await h.pools.migrator.query(`UPDATE shared_items SET setting_key = $3 WHERE account_id = $1 AND id = $2`, [accountId, item.id, KEY]);
    await h.pools.migrator.query(`UPDATE shared_item_versions SET definition = $3::jsonb WHERE account_id = $1 AND item_id = $2 AND version = 1`, [accountId, item.id, JSON.stringify({ value: 'Harbor Partner Clinic' })]);
    const linked = await owner.call('shared-items.link', { id: item.id, subAccountIds: RECEIVERS.map((s) => subId(h, s)) });
    const linkResults = linked.ok ? (linked.data as { results: { subAccountId: string; ok: boolean; error: unknown }[] }).results.map((r) => ({ ok: r.ok, error: r.error })) : null;
    const afterLink = await state();
    await h.pools.migrator.query(`INSERT INTO shared_item_versions (account_id, item_id, version, definition) VALUES ($1, $2, 2, $3::jsonb)`, [accountId, item.id, JSON.stringify({ value: 'Harbor Partner Clinics' })]);
    await h.pools.migrator.query(`UPDATE shared_items SET version = 2 WHERE account_id = $1 AND id = $2`, [accountId, item.id]);
    const push = await owner.call('shared-items.push', { id: item.id });
    const pushResult = push.ok ? await pushed(h, expect, (push.data as { push: { id: string } }).push.id, RECEIVERS) : null;

    const others: Record<string, { status: string; results: Record<string, { status: string; reason: string | null } | null> }> = {};
    for (const [key, name, v1, v2] of [
      ['general.date-format', 'Date format', 'day-month-year', 'year-month-day'],
      ['general.language', 'Language', 'en', 'fr-CA'],
    ] as const) {
      const id = await generalItem(h, expect, key, name, v1, RECEIVERS);
      const published = expect.done<{ push: { id: string } | null }>(await owner.call('shared-items.publish', { id, definition: { value: v2 } }), `publishing ${name}'s next version`);
      if (!published.push) throw new Error(`publishing ${name} started no push`);
      others[key] = await pushed(h, expect, published.push.id, RECEIVERS);
    }
    const held: Record<string, { dateFormat: unknown; language: unknown }> = {};
    for (const s of RECEIVERS) {
      const read = async (key: string) => expect.done<{ value: unknown }>(await adminOf(h, s).call('settings.get', { key }), `${s}'s Admin reading ${key}`).value;
      held[s] = { dateFormat: await read('general.date-format'), language: await read('general.language') };
    }
    return { before, link: { refusal: refusal(linked), results: linkResults }, afterLink, push: { refusal: refusal(push), result: pushResult }, after: await state(), others, held };
  },
};

export default checks;
