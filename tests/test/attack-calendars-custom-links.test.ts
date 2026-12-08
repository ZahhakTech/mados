// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, restDriver, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { ADMIN, BRAND, OWNER, calendar, entryOf, ok, rest, said, unique } from './attack-calendars.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const RUN = newId().slice(-6);
let n = 0;
const name = (word: string) => `${word}-${RUN}-${++n}`;
const harborHost = () => h.world.brands.find((b) => b.name === BRAND)?.host ?? '';
const visitorOn = (host: string): Driver => restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host, subAccountId: null, token: () => Promise.resolve(null) });
const resolve = (slug: string, host = harborHost()) => visitorOn(host).call('calendars.pages.resolve', { slug });
const admin = (subAccount = 'Acme') => rest(h, subAccount === 'Acme' ? ADMIN : subAccount === 'Juniper' ? 'Owner of Juniper' : `${subAccount} Admin`, subAccount);
const answer = (o: Outcome) => (o.ok ? `ok ${JSON.stringify(o.data)}` : JSON.stringify({ status: o.status, code: o.error.code, message: o.error.message }));

interface Cal {
  id: string;
  link: string;
}
async function named(slug: string | null, subAccount = 'Acme'): Promise<Cal> {
  const cal = await calendar(h, { name: unique('Bayside Dental cleaning'), timeZone: 'UTC' }, admin(subAccount));
  if (slug !== null) ok(await admin(subAccount).call('calendars.update', { id: cal.id, customSlug: slug }), `naming its link ${slug}`);
  return cal;
}

describe('claiming a name', () => {
  it("a name opens its Calendar's page on the Brand's host, and Birch (same Brand) cannot claim it: it is told a free variant", async () => {
    const slug = name('bayside-cleaning');
    const acme = await named(slug);
    const opened = await resolve(slug);
    const birch = await named(null, 'Birch');
    const own = ok<{ customSlug: string | null }>(await admin('Birch').call('calendars.get', { id: birch.id }), 'reading Birch’s Calendar').customSlug;
    const squat = await admin('Birch').call('calendars.update', { id: birch.id, customSlug: slug });
    const birchGet = ok<{ customSlug: string | null }>(await admin('Birch').call('calendars.get', { id: birch.id }), 'reading Birch’s Calendar');
    expect({
      opened: opened.ok ? (opened.data as { link: string }).link : answer(opened),
      squat: !squat.ok && squat.error.code === 'invalid_input' && (squat.error.fields ?? []).some((f) => f.path === 'customSlug') && squat.error.message.includes(`${slug}-2`),
      birch: birchGet.customSlug,
    }, said(squat)).toEqual({ opened: acme.link, squat: true, birch: own });
  }, 120_000);

  it("Birch cannot claim Acme's old name after Acme renamed its link, nor after Acme took the link away", async () => {
    const old = name('bayside-exam');
    const acme = await named(old);
    ok(await admin().call('calendars.update', { id: acme.id, customSlug: name('bayside-checkup') }), 'renaming');
    const birch = await named(null, 'Birch');
    const afterRename = await admin('Birch').call('calendars.update', { id: birch.id, customSlug: old });
    ok(await admin().call('calendars.update', { id: acme.id, customSlug: null }), 'taking the link away');
    const afterUnset = await admin('Birch').call('calendars.update', { id: birch.id, customSlug: old });
    expect({ afterRename: afterRename.ok ? 'taken by Birch' : afterRename.error.code, afterUnset: afterUnset.ok ? 'taken by Birch' : afterUnset.error.code }).toEqual({ afterRename: 'invalid_input', afterUnset: 'invalid_input' });
  }, 120_000);

  it('two Sub-accounts claiming one new name at once: exactly one gets it, and it opens that one', async () => {
    for (let round = 0; round < 4; round++) {
      const slug = name('bayside-whitening');
      const [a, b] = [await named(null), await named(null, 'Birch')];
      const [ra, rb] = await Promise.all([admin().call('calendars.update', { id: a.id, customSlug: slug }), admin('Birch').call('calendars.update', { id: b.id, customSlug: slug })]);
      const opened = await resolve(slug);
      const winner = ra.ok ? a : rb.ok ? b : null;
      const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM calendar_page_slugs WHERE slug = $1', [slug]);
      expect({ won: [ra, rb].filter((o) => o.ok).length, rows: Number(rows[0]?.n ?? 0), opens: opened.ok ? (opened.data as { link: string }).link : null }, `${answer(ra)} | ${answer(rb)}`).toEqual({ won: 1, rows: 1, opens: winner?.link ?? 'none' });
    }
  }, 180_000);

  it('reserved words and token-shaped names are refused on customSlug', async () => {
    const cal = await named(null);
    const answers: Record<string, string> = {};
    for (const slug of ['details', 'manage', 'c-abcdefgh12345678', 'ab', 'Bayside Cleaning', '-bayside']) {
      const out = await admin().call('calendars.update', { id: cal.id, customSlug: slug });
      answers[slug] = !out.ok && (out.error.fields ?? []).some((f) => f.path === 'customSlug') ? 'refused' : answer(out).slice(0, 120);
    }
    expect(answers).toEqual({ details: 'refused', manage: 'refused', 'c-abcdefgh12345678': 'refused', ab: 'refused', 'Bayside Cleaning': 'refused', '-bayside': 'refused' });
  }, 120_000);
});

describe('renaming', () => {
  it('an old name leads to the current one; after the link is taken away neither name opens anything', async () => {
    const old = name('bayside-hygiene');
    const now = name('bayside-hygiene-visit');
    const cal = await named(old);
    ok(await admin().call('calendars.update', { id: cal.id, customSlug: now }), 'renaming');
    const byOld = await resolve(old);
    const byNew = await resolve(now);
    ok(await admin().call('calendars.update', { id: cal.id, customSlug: null }), 'taking it away');
    const goneOld = await resolve(old);
    const goneNew = await resolve(now);
    expect({
      byOld: byOld.ok ? byOld.data : answer(byOld),
      byNew: byNew.ok ? byNew.data : answer(byNew),
      goneOld: goneOld.ok ? 'opens' : goneOld.error.code,
      goneNew: goneNew.ok ? 'opens' : goneNew.error.code,
    }).toEqual({ byOld: { link: cal.link, slug: now }, byNew: { link: cal.link, slug: now }, goneOld: 'not_found', goneNew: 'not_found' });
  }, 120_000);

  it('in the browser, an old name with a query string replaces itself with the current name, the query kept', async () => {
    const old = name('bayside-implants');
    const now = name('bayside-implant-consult');
    const cal = await named(old);
    ok(await admin().call('calendars.update', { id: cal.id, customSlug: now }), 'renaming');
    const browser = await h.browser();
    const page = await browser.page({ host: harborHost() });
    await page.goto(`https://${harborHost()}/book/${old}?ref=newsletter&utm_source=email`);
    await page.getByTestId('booking-page').waitFor({ state: 'visible', timeout: 20_000 });
    await page.waitForURL((url) => url.pathname.endsWith(`/book/${now}`), { timeout: 20_000 }).catch(() => undefined);
    const url = new URL(page.url());
    const title = await page.getByTestId('booking-calendar-name').innerText({ timeout: 20_000 }).catch(() => '');
    expect({ path: url.pathname, search: url.search, shown: title.includes('Bayside Dental cleaning') }).toEqual({ path: `/book/${now}`, search: '?ref=newsletter&utm_source=email', shown: true });
  }, 5 * 60_000);

  it('undoing a rename puts the earlier name back as the current one', async () => {
    const first = name('bayside-crowns');
    const second = name('bayside-crown-fitting');
    const cal = await named(first);
    ok(await admin().call('calendars.update', { id: cal.id, customSlug: second }), 'renaming');
    const entry = await entryOf(h, 'calendars.update', cal.id);
    const undo = await admin().call('activity-log.undo', { entryId: entry });
    const got = ok<{ customSlug: string | null; customLink: string | null }>(await admin().call('calendars.get', { id: cal.id }), 'reading it');
    const byFirst = await resolve(first);
    const bySecond = await resolve(second);
    expect({
      undo: undo.ok ? 'ok' : answer(undo),
      current: got.customSlug,
      link: got.customLink?.endsWith(`/book/${first}`) ?? false,
      byFirst: byFirst.ok ? (byFirst.data as { slug: string }).slug : answer(byFirst),
      bySecond: bySecond.ok ? (bySecond.data as { slug: string }).slug : answer(bySecond),
    }).toEqual({ undo: 'ok', current: first, link: true, byFirst: first, bySecond: first });
  }, 120_000);
});

describe('a name that opens nothing', () => {
  it("answers the one same not_found whatever the reason: unknown, unpublished, off, in the trash, its Sub-account in the trash, another Brand's, another Account's", async () => {
    const cases: Record<string, string> = {};
    cases['unknown'] = name('bayside-nothing');
    const unpublished = await named((cases['unpublished'] = name('bayside-hidden')));
    ok(await admin().call('calendars.pages.update', { calendarId: unpublished.id, published: false }), 'unpublishing');
    const off = await named((cases['off'] = name('bayside-off')));
    ok(await admin().call('calendars.update', { id: off.id, active: false }), 'turning it off');
    const trashed = await named((cases['trashed'] = name('bayside-trashed')));
    ok(await admin().call('calendars.delete', { id: trashed.id }), 'deleting the Calendar');
    await named((cases['other-account'] = name('juniper-cleaning')), 'Juniper');
    await named((cases['trashed-sub-account'] = name('cedar-cleaning')), 'Cedar');
    const cedarId = h.world.subAccount('Cedar').id;
    ok(await rest(h, OWNER, null).call('clients.delete', { id: cedarId, confirmName: 'Cedar' }), 'deleting Cedar');
    try {
      const answers: Record<string, string> = {};
      const times: Record<string, number> = {};
      for (const [why, slug] of Object.entries(cases)) {
        answers[why] = answer(await resolve(slug));
        const samples: number[] = [];
        for (let i = 0; i < 15; i++) {
          const t0 = performance.now();
          await resolve(slug);
          samples.push(performance.now() - t0);
        }
        samples.sort((a, b) => a - b);
        times[why] = samples[7] ?? 0;
      }
      const distinct = [...new Set(Object.values(answers))];
      const medians = Object.values(times);
      const spread = Math.max(...medians) - Math.min(...medians);
      expect({ distinct: distinct.length, notFound: distinct[0]?.includes('not_found') ?? false, comparable: spread < Math.max(25, 2 * Math.min(...medians)) }, `${JSON.stringify(answers)} medians ${JSON.stringify(times)}`).toEqual({ distinct: 1, notFound: true, comparable: true });
    } finally {
      ok(await rest(h, OWNER, null).call('clients.restore', { id: cedarId }), 'restoring Cedar');
    }
  }, 5 * 60_000);

  it("a name claimed in Acme opens nothing on another Brand's host, and a Sub-account of that Brand may take it there", async () => {
    const slug = name('bayside-veneers');
    await named(slug);
    const brand = ok<{ id: string; appHost: string }>(await rest(h, OWNER, null).call('brands.create', { name: unique('Bayside Partners') }), 'a second Brand');
    const birchId = h.world.subAccount('Birch').id;
    const harborBrand = h.world.brands.find((b) => b.name === BRAND)?.id ?? '';
    ok(await rest(h, OWNER, null).call('clients.update', { id: birchId, brandId: brand.id }), 'moving Birch to it');
    try {
      const onOther = await resolve(slug, brand.appHost);
      const birch = await named(null, 'Birch');
      const claim = await admin('Birch').call('calendars.update', { id: birch.id, customSlug: slug });
      const birchOpens = await resolve(slug, brand.appHost);
      const acmeStill = await resolve(slug);
      expect({
        onOther: onOther.ok ? 'opens' : onOther.error.code,
        claim: claim.ok ? 'ok' : answer(claim),
        birchOpens: birchOpens.ok ? (birchOpens.data as { link: string }).link : answer(birchOpens),
        acmeStill: acmeStill.ok,
      }).toEqual({ onOther: 'not_found', claim: 'ok', birchOpens: birch.link, acmeStill: true });
    } finally {
      ok(await rest(h, OWNER, null).call('clients.update', { id: birchId, brandId: harborBrand }), 'moving Birch back');
    }
  }, 5 * 60_000);

  it("a Client portal host opens no custom link", async () => {
    const slug = name('bayside-portal');
    await named(slug);
    const portal = await h.portal(BRAND);
    const out = await resolve(slug, portal.host);
    expect(out.ok ? `opens ${JSON.stringify(out.data)}` : 'nothing').toBe('nothing');
  }, 120_000);
});

describe('the definers trust nothing the input could forge', () => {
  it("the claim refuses another Sub-account's Calendar id, and the resolve refuses a caller that is no host visitor", async () => {
    const birch = await named(null, 'Birch');
    const acme = await named(null);
    const slug = name('bayside-forged');
    const tenant = await h.tenant(ADMIN, 'Acme');
    const forged = await h.db.withTenantClient(tenant, (c) => c.query('SELECT * FROM calendars_page_slug_claim($1, $2)', [birch.id, slug])).then(() => 'claimed', (e: unknown) => String((e as { code?: string }).code ?? e));
    const own = await h.db.withTenantClient(tenant, (c) => c.query('SELECT * FROM calendars_page_slug_claim($1, $2)', [acme.id, name('bayside-own')])).then(() => 'claimed', (e: unknown) => String((e as { code?: string }).code ?? e));
    const resolveAsStaff = await h.db.withTenantClient(tenant, (c) => c.query('SELECT * FROM calendars_page_slug_resolve($1)', [slug])).then(() => 'answered', (e: unknown) => String((e as { code?: string }).code ?? e));
    const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM calendar_page_slugs WHERE slug = $1', [slug]);
    expect({ forged, own, resolveAsStaff, rows: Number(rows[0]?.n ?? 0) }).toEqual({ forged: '42501', own: 'claimed', resolveAsStaff: '42501', rows: 0 });
  }, 120_000);
});
