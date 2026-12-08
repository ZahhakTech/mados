// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Outcome } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { asRole, code, ok, rest, type RoleSpec } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SAM = 'Sam';
const BIRCH_ADMIN = 'Birch Admin';
const MISSING = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
let n = 0;
const fresh = (name: string) => `${name} ${Date.now().toString(36)}${++n}`;

function needs(ctx: TestContext, ...tools: string[]): void {
  const missing = tools.filter((tool) => !h.registry.get(tool));
  if (missing.length) ctx.skip(`not built yet: ${missing.join(', ')}`);
}

interface Link { id: string; shortUrl: string; qrUrl: string; target: string; status: string }

async function link(input: Record<string, unknown>, who = SAM, subAccount = 'Acme'): Promise<Link> {
  const out = ok<{ link: Link | null }>(await rest(h, who, subAccount).call('links.create', { name: fresh('Spring offer'), ...input }), 'making a link');
  if (!out.link) throw new Error('links.create made no link');
  return out.link;
}

async function open(url: string, headers: Record<string, string> = {}): Promise<{ status: number; location: string | null; response: Response }> {
  const response = await h.fetch(url, { method: 'GET', headers });
  return { status: response.status, location: response.headers.get('location'), response };
}

const onHost = (url: string, host: string): string => {
  const u = new URL(url);
  u.host = host;
  return u.href;
};

function sameAsMissing(a: Outcome, b: Outcome, what: string): void {
  expect(code(a), what).toBe('not_found');
  expect(a, `${what}: exactly as for an id that never existed`).toEqual(b);
}

describe('where a link may lead', () => {
  it('only to http and https: a script, data, file or other address is refused however it is written, as a destination or a fallback', async (ctx) => {
    needs(ctx, 'links.create', 'links.update');
    const bad = [
      'javascript:alert(document.cookie)',
      'JaVaScRiPt:alert(1)',
      ' javascript:alert(1)',
      'java\tscript:alert(1)',
      'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      '//evil.example/landing',
      '/\\evil.example',
      'ftp://files.example/x',
    ];
    for (const url of bad) {
      const made = await rest(h, SAM).call('links.create', { name: fresh('Bad'), destination: { url } });
      expect(made.ok, `a link to ${JSON.stringify(url)} is refused`).toBe(false);
      const fallback = await rest(h, SAM).call('links.create', { name: fresh('Bad fallback'), destination: { url: 'https://acme.example/' }, fallbackUrl: url });
      expect(fallback.ok, `a fallback of ${JSON.stringify(url)} is refused`).toBe(false);
    }
    const good = await link({ destination: { url: 'https://acme.example/spring' } });
    for (const url of bad.slice(0, 3)) {
      expect((await rest(h, SAM).call('links.update', { id: good.id, destination: { url } })).ok, `changing a link to ${JSON.stringify(url)} is refused`).toBe(false);
      expect((await rest(h, SAM).call('links.update', { id: good.id, fallbackUrl: url })).ok, `changing its fallback to ${JSON.stringify(url)} is refused`).toBe(false);
    }
    const shown = await open(good.shortUrl);
    expect([shown.status, shown.location], 'the link still leads where it did').toEqual([302, 'https://acme.example/spring']);
  });

  it("a CSV's rows are held to the same rule: a script address is listed as rejected, never made", async (ctx) => {
    needs(ctx, 'links.create');
    const csv = Buffer.from('name,url\nGood,https://acme.example/a\nBad,javascript:alert(1)\nAlso bad,data:text/html,hi\n').toString('base64');
    const out = ok<{ links: Link[]; rejected: { row: number; reason: string }[] }>(await rest(h, SAM).call('links.create', { csvBase64: csv }), 'a CSV of links');
    expect(out.links.map((l) => l.target), 'only the good row is made').toEqual(['https://acme.example/a']);
    expect(out.rejected.length, 'the two script rows are rejected').toBe(2);
  });
});

describe("a code's hosts", () => {
  it("answers on its own Brand's hosts only: on another Account's Brand host, or a host nobody serves, it is not found", async (ctx) => {
    needs(ctx, 'links.create');
    const made = await link({ destination: { url: 'https://acme.example/spring' } });
    const own = await open(made.shortUrl);
    expect(own.status, 'it answers where it was made').toBe(302);
    const ours = new URL(made.shortUrl).host;
    const others = h.world.brands.filter((b) => b.accountId !== h.world.subAccount('Acme').accountId && b.host).map((b) => b.host);
    expect(others.length, 'the world has another Account with a Brand').toBeGreaterThan(0);
    for (const host of others) {
      const there = await open(onHost(made.shortUrl, host));
      expect(there.status === 302 && there.location === 'https://acme.example/spring', `Acme's code on ${host} (another Account's host) leads nowhere (got ${there.status} to ${there.location})`).toBe(false);
      const scan = await open(onHost(made.qrUrl, host));
      expect(scan.status === 302 && scan.location === 'https://acme.example/spring', `Acme's QR address on ${host} leads nowhere (got ${scan.status})`).toBe(false);
    }
    expect(ours, 'the link is on a host of its own Brand').not.toBe('');
  });

  it("sets no cookie and lets no one cache the redirect, and a place header our edge never writes is believed for nothing", async (ctx) => {
    needs(ctx, 'links.create', 'links.stats');
    const made = await link({ destination: { url: 'https://acme.example/spring' } });
    const shown = await open(made.shortUrl, { 'x-real-ip': '203.0.113.9', 'true-client-ip': '203.0.113.9', 'x-vercel-ip-country': 'KP', 'x-vercel-ip-city': 'Pyongyang', 'cloudfront-viewer-country': 'KP', 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' });
    expect(shown.status).toBe(302);
    expect(shown.response.headers.get('set-cookie'), 'no cookie').toBeNull();
    expect(shown.response.headers.get('cache-control') ?? '', 'the redirect is never cached').toMatch(/no-store|no-cache|private|max-age=0/);
    const period = { from: new Date(h.clock.now() - 86_400_000).toISOString(), to: new Date(h.clock.now() + 86_400_000).toISOString() };
    const stats = ok<unknown>(await rest(h, SAM).call('links.stats', { id: made.id, ...period, by: ['day', 'country', 'city'] }), "the link's stats");
    const text = JSON.stringify(stats);
    expect(text.includes('KP') || text.includes('Pyongyang'), "a visitor's own headers set no place in the stats").toBe(false);
  });
});

describe('isolation', () => {
  it("another Sub-account's link answers exactly as a missing one, for every tool that names it", async (ctx) => {
    needs(ctx, 'links.create', 'links.update', 'links.get', 'links.stats', 'links.qr.render');
    const birch = await link({ destination: { url: 'https://birch.example/' } }, BIRCH_ADMIN, 'Birch');
    const d = rest(h, SAM);
    for (const [tool, input] of [
      ['links.get', { id: birch.id }],
      ['links.update', { id: birch.id, name: 'Taken' }],
      ['links.update', { id: birch.id, destination: { url: 'https://attacker.example/' } }],
      ['links.update', { id: birch.id, delete: true }],
      ['links.stats', { id: birch.id, from: new Date(h.clock.now() - 86_400_000).toISOString(), to: new Date(h.clock.now()).toISOString() }],
      ['links.qr.render', { id: birch.id, format: 'svg' }],
    ] as const) {
      sameAsMissing(await d.call(tool, input), await d.call(tool, { ...input, id: MISSING }), `Sam calling ${tool} on Birch's link`);
    }
    const still = await open(birch.shortUrl);
    expect([still.status, still.location], "Birch's link still leads where Birch set it").toEqual([302, 'https://birch.example/']);
  });

  it("a destination naming another Sub-account's page or form is refused exactly as a missing one", async (ctx) => {
    needs(ctx, 'links.create', 'sites.projects.create', 'sites.projects.publish');
    const project = ok<{ id: string; pages: { id: string }[] }>(await rest(h, BIRCH_ADMIN, 'Birch').call('sites.projects.create', { type: 'website', name: fresh('Birch home') }), "Birch's site");
    ok(await rest(h, BIRCH_ADMIN, 'Birch').call('sites.projects.publish', { id: project.id }), "publishing Birch's site");
    const d = rest(h, SAM);
    const theirs = await d.call('links.create', { name: fresh('Theirs'), destination: { projectId: project.id } });
    const missing = await d.call('links.create', { name: fresh('Theirs'), destination: { projectId: MISSING } });
    expect(theirs.ok, "a link to Birch's page is refused").toBe(false);
    expect(theirs, 'exactly as a missing page').toEqual(missing);
  });
});

describe("a link's stats", () => {
  it('regression: stats without a day breakdown, or with no breakdown, answer internal', async (ctx) => {
    needs(ctx, 'links.create', 'links.stats');
    const made = await link({ destination: { url: 'https://acme.example/spring' } });
    await open(made.shortUrl);
    const period = { from: new Date(h.clock.now() - 86_400_000).toISOString(), to: new Date(h.clock.now() + 86_400_000).toISOString() };
    for (const by of [undefined, ['country'], ['device', 'city']]) {
      const out = await rest(h, SAM).call('links.stats', { id: made.id, ...period, ...(by ? { by } : {}) });
      expect(out.ok, `stats by ${JSON.stringify(by ?? 'nothing')}: ${JSON.stringify(out).slice(0, 200)}`).toBe(true);
    }
  });
});

describe("a trigger link's personal address", () => {
  const BROWSER = { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Safari/605.1.15' };
  const personal = (text: string) => /https:\/\/\S+/.exec(text.replace(/^Hi /, ''))?.[0] ?? '';
  const hitsOf = async (linkId: string) => (await h.pools.migrator.query<{ contact_id: string | null }>('SELECT contact_id FROM link_hits WHERE link_id = $1', [linkId])).rows;
  const clickedFor = async (contactId: string) =>
    Number((await h.pools.migrator.query<{ n: string }>("SELECT count(*)::text AS n FROM outbox_events WHERE event_type = 'links.trigger-link.clicked' AND record_id = $1", [contactId])).rows[0]?.n ?? 0);

  const roles: [string, RoleSpec][] = [['a Role with only view in Sites', { rights: { sites: ['view'] } }], ["an 'assigned to me only' Role", { rights: { sites: ['view'], contacts: ['view'] }, onlyAssigned: true }]];
  const castBob = async () => ok<{ id: string }>(await rest(h, SAM).call('contacts.create', { firstName: 'Bob', email: `bob.${Date.now().toString(36)}${++n}@example.com` }), 'Sam adding Bob');
  for (const [label, spec] of roles) {
    it(`regression: Kim on ${label} personalizes no address for a Contact she does not see, answered as for a missing Contact, and opening the shared one names no one`, async (ctx) => {
      needs(ctx, 'links.create', 'links.personalize');
      const contact = await castBob();
      const made = await link({ kind: 'trigger', destination: { url: 'https://acme.example/promo' } });
      const text = `Hi ${made.shortUrl}`;
      const [theirs, missing] = await asRole(h, 'Kim', spec, async () => [
        await rest(h, 'Kim').call('links.personalize', { text, contactId: contact.id }),
        await rest(h, 'Kim').call('links.personalize', { text, contactId: MISSING }),
      ]);
      expect(theirs, 'exactly as for a Contact that does not exist').toEqual(missing);
      if (theirs.ok) expect(theirs.data, 'the text comes back as it was, with no link').toEqual({ text, linkIds: [] });
      const before = await clickedFor(contact.id);
      const opened = await open(personal(theirs.ok ? (theirs.data as { text: string }).text : text) || made.shortUrl, BROWSER);
      expect(opened.status, 'the shared address still opens').toBe(302);
      await h.engine?.settle();
      expect((await hitsOf(made.id)).every((hit) => hit.contact_id === null), 'its openings name no Contact').toBe(true);
      expect(await clickedFor(contact.id), "and start nothing for Bob").toBe(before);
    });
  }

  const openedNineTimes = async () => {
    const contact = await castBob();
    const made = await link({ kind: 'trigger', destination: { url: 'https://acme.example/promo' } });
    const out = ok<{ text: string }>(await rest(h, SAM).call('links.personalize', { text: `Hi ${made.shortUrl}`, contactId: contact.id }), "Sam personalizing it for Bob");
    const url = personal(out.text);
    expect(url, 'a personal address').not.toBe('');
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) statuses.push((await open(url, { ...BROWSER, 'x-forwarded-for': '203.0.113.9' })).status);
    statuses.push((await open(url, { ...BROWSER, 'x-forwarded-for': '203.0.113.10' })).status);
    await h.engine?.settle();
    return { contact, made, statuses };
  };

  it('regression: one address opening a personal address eight times starts the trigger five times, another address once more, and every opening goes on to the destination', async (ctx) => {
    needs(ctx, 'links.create', 'links.personalize');
    const { contact, statuses } = await openedNineTimes();
    expect(statuses, 'every opening goes on to the destination').toEqual(Array(9).fill(302));
    expect(await clickedFor(contact.id), 'five openings from the first address start the trigger, one from the second').toBe(6);
  });

  it('regression: openings of a link past five an hour from one address are counted in its figures', async (ctx) => {
    needs(ctx, 'links.create', 'links.personalize', 'links.stats');
    const { made } = await openedNineTimes();
    const period = { from: new Date(h.clock.now() - 86_400_000).toISOString(), to: new Date(h.clock.now() + 86_400_000).toISOString() };
    const stats = ok<{ scans: number; clicks: number }>(await rest(h, SAM).call('links.stats', { id: made.id, ...period }), "the link's figures");
    expect(stats.scans + stats.clicks, 'all nine openings are counted').toBe(9);
  });
});

