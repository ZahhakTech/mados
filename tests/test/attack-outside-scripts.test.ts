// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { refusedForOrigin } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, restDriver, type ClientFetch, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { loggedBy } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const said = (o: Outcome): string => (o.ok ? 'ok' : `${o.error.code}: ${o.error.message}`);
const owner = () => h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');

function done<T>(o: Outcome, what: string): T {
  if (!o.ok) throw new Error(`${what}: ${said(o)}`);
  return o.data as T;
}

function srcOf(code: string): string {
  const src = /<script[^>]*\ssrc="([^"]+)"/.exec(code)?.[1];
  if (!src) throw new Error(`no script src in the install code: ${code}`);
  return src;
}

async function load(url: string, page: string): Promise<{ status: number; type: string; length: number }> {
  const response = await h.fetch(url, { method: 'GET', headers: { referer: `https://${page}/`, 'sec-fetch-dest': 'script' } });
  const body = await response.text();
  return { status: response.status, type: (response.headers.get('content-type') ?? '').split(';')[0] ?? '', length: body.length };
}

function visitorFrom(origin: string | null): Driver {
  const fetch: ClientFetch = (url, init) => h.fetch(url, { ...init, headers: { ...init.headers, ...(origin ? { origin } : {}) } });
  return restDriver({ registry: h.registry, client: h.client, fetch, host: h.world.brand('Harbor Digital').host, subAccountId: h.world.subAccount('Acme').id, token: () => Promise.resolve(null) });
}

type Widget = { id: string; widgetKey: string; installCode: string };
const widget = async (allowedHosts: string[]) =>
  done<Widget>(await owner().call('sites.chat-widgets.create', { name: `Outside ${Date.now().toString(36)}`, allowedHosts, preChat: [] }), 'making a chat widget');

describe("the scripts an outside website's install code names", () => {
  it("regression: a chat widget's install code names /_ps/chat.js on the sites domain, which answers no script, so no chat shows on any outside website", async () => {
    const w = await widget([]);
    const src = srcOf(w.installCode);
    expect(new URL(src).pathname, 'the install code names the chat script').toBe('/_ps/chat.js');
    const got = await load(src, 'shop.example.com');
    expect({ status: got.status, script: /javascript/.test(got.type) }, `GET ${src}: ${got.type}`).toEqual({ status: 200, script: true });
  });

  it('regression: the tracking install code names /_ps/track.js on the sites domain, which answers no script, so no page view from an outside website is recorded', async () => {
    const installed = done<{ code: string }>(await owner().call('sites.tracking.install', { hosts: ['shop.example.com'] }), 'getting the tracking install code');
    const src = srcOf(installed.code);
    expect(new URL(src).pathname, 'the install code names the tracking script').toBe('/_ps/track.js');
    const got = await load(src, 'shop.example.com');
    expect({ status: got.status, script: /javascript/.test(got.type) }, `GET ${src}: ${got.type}`).toEqual({ status: 200, script: true });
  });
});

describe('the live-chat visitor tools called from the website the widget is on', () => {
  it("regression: live-chat.visitor.open and .write from a page on a host the widget allows (or on any host, for a widget allowing none) are refused as from another origin", async () => {
    const anyHost = await widget([]);
    const listed = await widget(['shop.example.com']);
    const out: Record<string, string> = {};
    for (const [name, w, host] of [['any host', anyHost, 'www.example.com'], ['listed host', listed, 'shop.example.com']] as const) {
      const page = visitorFrom(`https://${host}`);
      const opened = await page.call('live-chat.visitor.open', { widgetKey: w.widgetKey, pageUrl: `https://${host}/pricing` });
      out[`${name}: open`] = opened.ok ? 'ok' : refusedForOrigin(opened.error) ? 'refused as another origin' : said(opened);
      const token = done<{ visitorToken: string }>(await visitorFrom(null).call('live-chat.visitor.open', { widgetKey: w.widgetKey, pageUrl: `https://${host}/pricing` }), `opening ${name} with no Origin`).visitorToken;
      const wrote = await page.call('live-chat.visitor.write', { widgetKey: w.widgetKey, visitorToken: token, body: 'Hello from the website' });
      out[`${name}: write`] = wrote.ok ? 'ok' : refusedForOrigin(wrote.error) ? 'refused as another origin' : said(wrote);
    }
    expect(out).toEqual({ 'any host: open': 'ok', 'any host: write': 'ok', 'listed host: open': 'ok', 'listed host: write': 'ok' });
  });

  it("a page on a host a widget does not list is refused as from another origin when it opens the chat", async () => {
    const listed = await widget(['shop.example.com']);
    const opened = await visitorFrom('https://attacker.example').call('live-chat.visitor.open', { widgetKey: listed.widgetKey, pageUrl: 'https://attacker.example/' });
    expect(!opened.ok && refusedForOrigin(opened.error), said(opened)).toBe(true);
  });
});

describe("the tracking script's key", () => {
  type Tracking = { siteKey: string | null; code: string | null; hosts: string[] };
  it("regression: the first sites.tracking.install, with no hosts, makes a key its undo takes back: after it and its undo, sites.tracking.get reads as before it", async () => {
    const cedar = h.as('Owner of Harbor', { subAccount: 'Cedar' }).driver('rest');
    const read = async () => done<Tracking>(await cedar.call('sites.tracking.get', {}), "reading Cedar's tracking script");
    const before = await read();
    expect(before, 'Cedar has no tracking script yet').toEqual({ siteKey: null, code: null, hosts: [] });
    const { outcome, entries, lines } = await loggedBy(h, 'sites.tracking.install', () => cedar.call('sites.tracking.install', { hosts: [] }));
    const installed = done<Tracking>(outcome, 'getting the tracking script, with no hosts');
    const entryId = outcome.ok ? outcome.operation?.entryId : undefined;
    if (entries > 0) done(await cedar.call('activity-log.undo', { entryId }), 'undoing the install');
    expect(await read(), `after the install (answering key ${installed.siteKey ?? 'none'}, logging ${entries} entries: ${JSON.stringify(lines)}) and its undo, get reads as before`).toEqual(before);
  });

  it('regression: the first sites.tracking.install, undone and that undone again, comes back under the same key: get reads as after the install', async () => {
    const birch = h.as('Owner of Harbor', { subAccount: 'Birch' }).driver('rest');
    const read = async () => done<Tracking>(await birch.call('sites.tracking.get', {}), "reading Birch's tracking script");
    expect(await read(), 'guard: Birch has no tracking script yet').toEqual({ siteKey: null, code: null, hosts: [] });
    const installedOut = await birch.call('sites.tracking.install', { hosts: ['shop.example.com'] });
    const installed = done<Tracking>(installedOut, 'installing the tracking script');
    const undone = await birch.call('activity-log.undo', { entryId: installedOut.ok ? installedOut.operation?.entryId : undefined });
    const whileUndone = await read();
    const redone = await birch.call('activity-log.undo', { entryId: undone.ok ? undone.operation?.entryId : undefined });
    expect({ undone: undone.ok, whileUndone: whileUndone.siteKey, redone: redone.ok, after: await read() }).toEqual({ undone: true, whileUndone: null, redone: true, after: installed });
  });
});
