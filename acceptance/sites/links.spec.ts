// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { bindDomain, brands, owner } from '../_support/brands.ts';
import {
  BIRCH_ADMIN, LYON, MISSING, PARIS, PL, S, USER, addressOf, asKim, assistant, brandPrimary, call, done, forbiddenEach, loggedBy, mentions, open, ownHost, publish, refused,
  rest, sameRefusal, siteWith, undoAction, visitorFrom, without,
} from './helpers.ts';
import * as BR from '../contracts/brands.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.pages.create', 'sites.projects.publish', 'links.qr.render'];

export const uses: BindingFile['uses'] = {
  'sites.link.create.ac1': BASE,
  'sites.link.create.ac2': BASE,
  'sites.link.create.ac3': BASE,
  'sites.link.create.ac4': BASE,
  'sites.link.create.ac5': BASE,
  'sites.link.create.ac6': BASE,
  'sites.link.create.ac7': [...BASE, 'brands.list', 'brands.domains.add', 'brands.domains.verify', 'brands.links.set'],
  'sites.link.create.ac8': [...BASE, 'activity-log.undo'],
  'sites.link.create.ac9': BASE,
  'sites.link.analytics.ac1': [...BASE, 'links.create'],
  'sites.link.analytics.ac2': [...BASE, 'links.create'],
  'sites.link.analytics.ac3': [...BASE, 'links.create'],
  'sites.link.analytics.ac4': [...BASE, 'links.create'],
  'sites.link.analytics.ac5': [...BASE, 'links.create', 'grants.create'],
};

async function menuSite(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0]) {
  return publish(h, expect, await siteWith(h, expect, 'Acme home', ['/', '/menu', '/spring-menu']));
}

async function menuCode(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], site: Awaited<ReturnType<typeof menuSite>>, extra: Record<string, unknown> = {}) {
  const made = await done(expect, rest(h, USER), PL.LinkCreate, { kind: 'qr', name: 'Menu code', destination: { url: addressOf(site, '/menu') }, ...extra }, 'making the QR code for /menu');
  if (!made.link) throw new Error('no link was made');
  return made.link;
}

async function leadsTo(h: Parameters<typeof rest>[0], url: string, headers: Record<string, string> = {}): Promise<string | null> {
  const shown = await open(h, url, headers);
  return shown.status >= 300 && shown.status < 400 ? shown.response.headers.get('location') : null;
}

const week = (h: Parameters<typeof rest>[0]) => ({ from: new Date(h.clock.now() - 7 * 86_400_000).toISOString(), to: new Date(h.clock.now() + 60_000).toISOString() });

export default {
  'sites.link.create.ac1': async ({ h, expect }) => {
    const site = await menuSite(h, expect);
    const primary = await brandPrimary(h, expect);
    const code = await menuCode(h, expect, site, { style: { foreground: primary } });
    expect.equal(code.style.foreground.toLowerCase(), primary, "the code is in Acme's colours");
    const svg = await done(expect, rest(h, USER), PL.LinkQr, { id: code.id, format: 'svg' }, 'downloading it as SVG');
    expect.ok(svg.contentType.startsWith('image/svg+xml') && Buffer.from(svg.contentBase64, 'base64').toString('utf8').includes('<svg'), 'an SVG file');
    expect.equal(svg.encodes, code.qrUrl, 'the code scans to the short link');
    expect.equal(await leadsTo(h, code.qrUrl), addressOf(site, '/menu'), 'which opens /menu');
    await loggedBy(h, expect, code.id, USER, 'the code');
  },
  'sites.link.create.ac2': async ({ h, expect }) => {
    const site = await menuSite(h, expect);
    const code = await menuCode(h, expect, site);
    await done(expect, rest(h, USER), PL.LinkUpdate, { id: code.id, destination: { url: addressOf(site, '/spring-menu') } }, 'changing its destination');
    expect.equal(await leadsTo(h, code.qrUrl), addressOf(site, '/spring-menu'), 'the same printed code now opens /spring-menu');
  },
  'sites.link.create.ac3': async ({ h, expect }) => {
    await asKim(h, without('create'), async (kim) => forbiddenEach(expect, await call(kim, PL.LinkCreate, { kind: 'qr', destination: { url: 'https://acme.example/menu' } }), 'making a QR code'));
  },
  'sites.link.create.ac4': async ({ h, expect }) => {
    const message = refused(expect, await call(rest(h, USER), PL.LinkCreate, { kind: 'short', destination: { url: 'javascript:alert(1)' } }), 'invalid_input', 'a link to javascript:alert(1)', 'destination.url');
    mentions(expect, message, ['http'], 'only http and https addresses and our own pages are allowed');
  },
  'sites.link.create.ac5': async ({ h, expect }) => {
    const rows = Array.from({ length: 100 }, (_, i) => `Code ${i + 1},${[7, 42, 93].includes(i + 1) ? (i + 1 === 7 ? 'javascript:void(0)' : i + 1 === 42 ? 'not a link' : 'ftp://files.example/x') : `https://acme.example/item/${i + 1}`}`);
    const out = await done(expect, rest(h, USER), PL.LinkCreate, { kind: 'qr', csvBase64: Buffer.from(['name,url', ...rows].join('\n')).toString('base64') }, 'making codes from the CSV');
    expect.equal(out.links.length, 97, '97 codes are made');
    expect.equal(out.rejected.map((r) => r.row).sort((a, b) => a - b), [7, 42, 93], 'the 3 rows are listed');
    expect.ok(out.rejected.every((r) => r.reason.length > 0), 'with the reason');
  },
  'sites.link.create.ac6': async ({ h, expect }) => {
    const site = await menuSite(h, expect);
    const fallback = addressOf(site, '/');
    const code = await menuCode(h, expect, site, { expiresAt: new Date(h.clock.now() + 3600_000).toISOString(), fallbackUrl: fallback });
    await h.clock.advance(26 * 3600_000);
    expect.equal(await leadsTo(h, code.qrUrl), fallback, 'the fallback page opens');
  },
  'sites.link.create.ac7': async ({ h, expect }) => {
    const site = await menuSite(h, expect);
    const brand = (await brands(h, expect)).find((b) => b.name === 'Harbor Digital');
    if (!brand) throw new Error('no Harbor Digital');
    const codes = [];
    for (let i = 0; i < 40; i++) codes.push(await menuCode(h, expect, site, { name: `Flyer ${i}` }));
    const oldHost = new URL(codes[0]?.qrUrl ?? 'https://x').host;
    const host = ownHost(h, 'go.harbor-links.example');
    await bindDomain(h, expect, brand.id, host, 'links');
    await done(expect, owner(h), BR.LinksSet, { brandId: brand.id, host }, 'changing the short-link domain');
    try {
      for (const code of codes) expect.equal(await leadsTo(h, code.qrUrl), addressOf(site, '/menu'), 'the printed codes keep working');
      const fresh = await menuCode(h, expect, site, { name: 'New flyer' });
      expect.ok(new URL(fresh.qrUrl).host === host && host !== oldHost, 'new codes use the new domain');
    } finally {
      if (brand.linkHost) await call(owner(h), BR.LinksSet, { brandId: brand.id, host: brand.linkHost });
    }
  },
  'sites.link.create.ac8': async ({ h, expect }) => {
    const site = await menuSite(h, expect);
    const code = await menuCode(h, expect, site);
    await done(expect, rest(h, USER), PL.LinkUpdate, { id: code.id, destination: { url: addressOf(site, '/spring-menu') } }, 'changing its destination');
    await undoAction(h, expect, code.id, PL.LinkUpdate.name);
    expect.equal(await leadsTo(h, code.qrUrl), addressOf(site, '/menu'), 'scans go to /menu again');
  },
  'sites.link.create.ac9': async ({ h, expect }) => {
    const site = await menuSite(h, expect);
    const code = await menuCode(h, expect, site);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    sameRefusal(expect, await call(birch, PL.LinkQr, { id: code.id, format: 'png' }), await call(birch, PL.LinkQr, { id: MISSING, format: 'png' }), "the Admin of Birch opening Acme's code");
  },

  'sites.link.analytics.ac1': async ({ h, expect }) => {
    const site = await menuSite(h, expect);
    const code = await menuCode(h, expect, site);
    for (let i = 0; i < 120; i++) await visitorFrom(h, i % 2 ? PARIS : LYON).fetch(code.qrUrl);
    for (let i = 0; i < 30; i++) await visitorFrom(h, PARIS).fetch(code.shortUrl);
    const stats = await done(expect, rest(h, USER), PL.LinkStats, { id: code.id, ...week(h), by: ['day', 'device', 'city'] }, 'opening its figures');
    expect.equal([stats.scans, stats.clicks], [120, 30], 'they see 120 scans and 30 clicks');
    expect.ok(stats.rows.some((r) => r.key['city'] === 'Paris') && stats.rows.some((r) => r.key['city'] === 'Lyon') && stats.rows.every((r) => 'day' in r.key && 'device' in r.key), 'by day, device and city');
  },
  'sites.link.analytics.ac2': async ({ h, expect }) => {
    const site = await menuSite(h, expect);
    const code = await menuCode(h, expect, site, { kind: 'short' });
    const before = await done(expect, rest(h, USER), PL.LinkStats, { id: code.id, ...week(h) }, 'the figures before');
    await open(h, code.shortUrl, { 'user-agent': S.SCANNER_AGENTS[1] });
    const after = await done(expect, rest(h, USER), PL.LinkStats, { id: code.id, ...week(h) }, 'the figures after');
    expect.equal([after.scanners, after.clicks], [before.scanners + 1, before.clicks], 'the fetch is counted apart, and no click is recorded');
  },
  'sites.link.analytics.ac3': async ({ h, expect }) => {
    const site = await menuSite(h, expect);
    const code = await menuCode(h, expect, site);
    await asKim(h, without('view'), async (kim) => forbiddenEach(expect, await call(kim, PL.LinkStats, { id: code.id, ...week(h) }), 'opening the figures'));
  },
  'sites.link.analytics.ac4': async ({ h, expect }) => {
    const site = await menuSite(h, expect);
    const code = await menuCode(h, expect, site);
    refused(expect, await call(rest(h, USER), PL.LinkStats, { id: code.id, from: new Date(h.clock.now()).toISOString(), to: new Date(h.clock.now() - 86_400_000).toISOString() }), 'invalid_input', 'a range that ends before it starts', 'to');
  },
  'sites.link.analytics.ac5': async ({ h, expect }) => {
    const site = await menuSite(h, expect);
    const code = await menuCode(h, expect, site);
    for (let i = 0; i < 120; i++) await open(h, code.qrUrl);
    const { driver } = await assistant(h, expect);
    const theirs = await done(expect, driver, PL.LinkStats, { id: code.id, ...week(h) }, "the assistant asking for last week's scans");
    const screen = await done(expect, rest(h, USER), PL.LinkStats, { id: code.id, ...week(h) }, 'the screen');
    expect.equal([theirs.scans, screen.scans], [120, 120], 'it gets 120, the same figure the screen shows');
  },
} satisfies Bindings;
