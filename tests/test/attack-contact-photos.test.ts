// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { channelSeam, type ChannelProvider } from '@mados/conversations';
import { metaMessaging } from '@mados/networks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { createFakeHttp } from '../src/fakes-http.ts';
import { installMetaGraph } from '../src/fakes-meta-graph.ts';
import { boot, type Harness } from '../src/index.ts';
import { MINUTE, later } from './attack-bulk-send.ts';
import { connectPage, fresh, stored } from './attack-conversations.ts';
import { ok, rest } from './attack-records.ts';

const ADMIN = 'Acme Admin';
const MB5 = 5 * 1024 * 1024;

let h: Harness;
let r: Harness;

const mediaAsked: (number | null)[] = [];
let duringProfile: (() => Promise<void>) | null = null;
let failMedia = false;

beforeAll(async () => {
  const template = await acceptanceTemplate();
  [h, r] = await Promise.all([boot({ template, engine: true }), boot({ template, engine: true, relay: { channels: true } })]);
  const base = r.fakes.facebook.connector;
  const profile = base.profile?.bind(base);
  const media = base.media?.bind(base);
  const hideComment = base.hideComment?.bind(base);
  if (!profile || !media || !hideComment) throw new Error('the fake Facebook gives no profile, media or hideComment');
  const served: ChannelProvider = {
    hideComment: (request) => hideComment(request),
    async profile(request) {
      const hook = duringProfile;
      duringProfile = null;
      if (hook) await hook();
      return profile(request);
    },
    async media(request) {
      mediaAsked.push(request.maxBytes ?? null);
      if (failMedia) {
        failMedia = false;
        throw new Error('the network did not answer');
      }
      return media(request);
    },
  };
  r.fakes.relay.serve(channelSeam('facebook'), served);
}, 10 * 60_000);
afterAll(async () => {
  await Promise.all([h?.close(), r?.close()]);
});

type Picture = { contentType: string; contentBase64: string };
const picture = (bytes: Buffer, contentType: string): Picture => ({ contentType, contentBase64: bytes.toString('base64') });
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (word: string): Buffer => Buffer.concat([PNG_SIGNATURE, Buffer.from(`IHDR a picture of ${word}`)]);
function jpeg(size: number): Buffer {
  const bytes = Buffer.alloc(size, 0x41);
  bytes.set([0xff, 0xd8, 0xff, 0xe0], 0);
  return bytes;
}
const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

const settle = async (x: Harness) => {
  await x.engine?.settle();
  await new Promise((resolve) => setTimeout(resolve, 300));
  await x.engine?.settle();
};
const someone = () => `person-${fresh('p').slice(-8)}`;

async function writes(x: Harness, network: 'facebook' | 'instagram', account: string, from: string, pic?: Picture, name = 'Ada Lovelace'): Promise<string> {
  const body = fresh(`hello on ${network}`);
  expect((await x.fakes[network].receive({ account, from, body, name, ...(pic === undefined ? {} : { picture: pic }) })).status).toBe(200);
  const [row] = await stored(x, body);
  if (!row) throw new Error(`the message "${body}" was not kept`);
  await settle(x);
  await later(x, MINUTE);
  await settle(x);
  return row.contact_id;
}

interface Looks {
  version: number;
  firstName: string | null;
  lastName: string | null;
  companyName: string | null;
  photoFileId: string | null;
}
const looks = async (x: Harness, id: string): Promise<Looks> => {
  const c = ok<Looks>(await rest(x, ADMIN).call('contacts.get', { id }), 'reading the Contact');
  return { version: c.version, firstName: c.firstName ?? null, lastName: c.lastName ?? null, companyName: c.companyName ?? null, photoFileId: c.photoFileId ?? null };
};

async function filesOf(x: Harness, contactId: string): Promise<{ id: string; name: string; contentType: string; bytes: Buffer }[]> {
  const { rows } = await x.pools.admin.query<{ id: string; name: string; content_type: string; content: Buffer | null }>(
    `SELECT f.id, f.name, f.content_type, b.content FROM record_files f
       LEFT JOIN record_file_blobs b ON b.sub_account_id = f.sub_account_id AND b.account_id = f.account_id AND b.storage_key = f.storage_key
      WHERE f.record_id = $1 AND f.deleted_at IS NULL ORDER BY f.id`,
    [contactId],
  );
  return rows.map((row) => ({ id: row.id, name: row.name, contentType: row.content_type, bytes: row.content ?? Buffer.alloc(0) }));
}

async function photoOf(x: Harness, contactId: string, bytes?: Buffer): Promise<{ photo: { contentType: string; same: boolean | null } | null; files: number }> {
  const { photoFileId } = await looks(x, contactId);
  const files = await filesOf(x, contactId);
  const file = files.find((f) => f.id === photoFileId);
  if (photoFileId === null) return { photo: null, files: files.length };
  return { photo: { contentType: file?.contentType ?? 'missing', same: bytes === undefined ? null : (file?.bytes.equals(bytes) ?? false) }, files: files.length };
}

async function tablesHolding(x: Harness, needle: string): Promise<string[]> {
  const { rows: tables } = await x.pools.admin.query<{ s: string; t: string }>(
    "SELECT table_schema AS s, table_name AS t FROM information_schema.tables WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1, 2",
  );
  const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
  const found: string[] = [];
  for (const { s, t } of tables) {
    const { rows } = await x.pools.admin.query(`SELECT 1 FROM ${quote(s)}.${quote(t)} x WHERE x::text LIKE $1 LIMIT 1`, [`%${needle}%`]);
    if (rows.length > 0) found.push(`${s}.${t}`);
  }
  return found;
}

describe("a Messenger or Instagram Contact's photo from the network", () => {
  let page = '';
  let gram = '';
  beforeAll(async () => {
    page = (await connectPage(h, 'Acme', 'facebook')).page;
    gram = (await connectPage(h, 'Acme', 'instagram')).page;
  }, 120_000);

  it('a picture whose bytes are not a JPEG, PNG, GIF or WebP (an HTML page called a PNG, an SVG with a script, a PDF called a JPEG) is not filed, whatever type the network gives; a PNG on Messenger and a GIF on Instagram are filed as the photo', async () => {
    const html = Buffer.from('<html><body><script>fetch("/steal?c="+document.cookie)</script></body></html>');
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script></svg>');
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n');
    const pngBytes = png('Ada');
    const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.from('a picture of Grace')]);
    const seen = {
      html: await photoOf(h, await writes(h, 'facebook', page, someone(), picture(html, 'image/png'))),
      svg: await photoOf(h, await writes(h, 'facebook', page, someone(), picture(svg, 'image/svg+xml'))),
      pdf: await photoOf(h, await writes(h, 'facebook', page, someone(), picture(pdf, 'image/jpeg'))),
      png: await photoOf(h, await writes(h, 'facebook', page, someone(), picture(pngBytes, 'image/png')), pngBytes),
      gif: await photoOf(h, await writes(h, 'instagram', gram, someone(), picture(gif, 'image/gif'), 'grace.hopper'), gif),
    };
    expect(seen).toEqual({
      html: { photo: null, files: 0 },
      svg: { photo: null, files: 0 },
      pdf: { photo: null, files: 0 },
      png: { photo: { contentType: 'image/png', same: true }, files: 1 },
      gif: { photo: { contentType: 'image/gif', same: true }, files: 1 },
    });
  }, 300_000);

  it('a picture of 5 MB and one byte is not filed; one of exactly 5 MB is', async () => {
    const over = jpeg(MB5 + 1);
    const exact = jpeg(MB5);
    const seen = {
      over: await photoOf(h, await writes(h, 'facebook', page, someone(), picture(over, 'image/jpeg'))),
      exact: await photoOf(h, await writes(h, 'facebook', page, someone(), picture(exact, 'image/jpeg')), exact),
    };
    expect(seen).toEqual({ over: { photo: null, files: 0 }, exact: { photo: { contentType: 'image/jpeg', same: true }, files: 1 } });
  }, 300_000);

  it("a picture the scan flags is not filed, and the person's next message, with a clean picture, files that one", async () => {
    const person = someone();
    const flagged = Buffer.concat([png('flagged'), Buffer.from(EICAR)]);
    const id = await writes(h, 'facebook', page, person, picture(flagged, 'image/png'));
    const first = await photoOf(h, id);
    const clean = png('clean');
    await writes(h, 'facebook', page, person, picture(clean, 'image/png'));
    expect({ first, then: await photoOf(h, id, clean), named: (await looks(h, id)).firstName }).toEqual({
      first: { photo: null, files: 0 },
      then: { photo: { contentType: 'image/png', same: true }, files: 1 },
      named: 'Ada',
    });
  }, 300_000);

  it('a photo someone set by hand is never replaced by the picture the network gives later', async () => {
    const person = someone();
    const id = await writes(h, 'facebook', page, person);
    const mine = png('mine');
    const file = ok<{ id: string }>(await rest(h, ADMIN).call('records.files.upload', { recordId: id, name: 'mine.png', contentType: 'image/png', contentBase64: mine.toString('base64') }), 'uploading a photo');
    ok(await rest(h, ADMIN).call('contacts.update', { id, version: (await looks(h, id)).version, photoFileId: file.id }), 'setting it as the photo');
    await writes(h, 'facebook', page, person, picture(png('network'), 'image/png'));
    const now = await photoOf(h, id, mine);
    expect({ hers: (await looks(h, id)).photoFileId === file.id, ...now }).toEqual({ hers: true, photo: { contentType: 'image/png', same: true }, files: 1 });
  }, 300_000);

  it('a photo someone took away by hand stays away: the next message files nothing and sets no photo', async () => {
    const person = someone();
    const first = png('first');
    const id = await writes(h, 'facebook', page, person, picture(first, 'image/png'));
    expect(await photoOf(h, id, first), 'the network picture is the photo first').toEqual({ photo: { contentType: 'image/png', same: true }, files: 1 });
    ok(await rest(h, ADMIN).call('contacts.update', { id, version: (await looks(h, id)).version, photoFileId: null }), 'taking the photo away');
    await writes(h, 'facebook', page, person, picture(png('second'), 'image/png'));
    expect(await photoOf(h, id)).toEqual({ photo: null, files: 1 });
  }, 300_000);

  it("the picture's address is kept nowhere in the database once its picture is the photo", async () => {
    const person = someone();
    const bytes = png('kept');
    const id = await writes(h, 'facebook', page, person, picture(bytes, 'image/png'));
    const asked = await h.fakes.facebook.connector.profile?.({ account: page, person });
    const url = asked?.pictureUrl ?? '';
    const pictureId = url.split('/').pop() ?? '';
    const { photoFileId } = await looks(h, id);
    expect({ url: url.startsWith('https://'), pictureId: pictureId.length >= 16, photo: await photoOf(h, id, bytes) }).toEqual({ url: true, pictureId: true, photo: { photo: { contentType: 'image/png', same: true }, files: 1 } });
    expect({ url: await tablesHolding(h, url), id: await tablesHolding(h, pictureId), photoFound: (await tablesHolding(h, photoFileId ?? 'none')).includes('public.contacts') }).toEqual({ url: [], id: [], photoFound: true });
  }, 600_000);
});

describe("a Contact's photo through the relay", () => {
  const acme = () => r.world.subAccount('Acme').id;
  let page = '';
  beforeAll(async () => {
    page = fresh('Relay Page');
    ok(await rest(r, ADMIN).call('channel-accounts.connect', { channel: 'facebook', name: page, credentials: { code: r.fakes.facebook.signIn({ name: page }) } }), 'connecting a Page through the relay');
  }, 120_000);
  const calls = (at: number) =>
    r.fakes.relay.calls
      .slice(at)
      .filter((c) => c.seam === 'conversations.channel.facebook')
      .map((c) => ({ call: `${c.method ?? '?'}:${c.status ?? 'none'}`, subAccount: c.subAccountId === acme() ? 'Acme' : String(c.subAccountId) }));

  it("the picture is read through the relay's conversations.channel.facebook seam's media, naming Acme, with at most 5 MB asked; a picture over 5 MB is not filed", async () => {
    const at = r.fakes.relay.calls.length;
    const asked = mediaAsked.length;
    const bytes = png('relayed');
    const filed = await photoOf(r, await writes(r, 'facebook', page, someone(), picture(bytes, 'image/png')), bytes);
    const big = await photoOf(r, await writes(r, 'facebook', page, someone(), picture(jpeg(MB5 + 1), 'image/jpeg')));
    const seen = calls(at);
    expect({
      filed,
      big,
      methods: [...new Set(seen.map((c) => c.call))].sort(),
      named: [...new Set(seen.map((c) => c.subAccount))],
      maxBytes: [...new Set(mediaAsked.slice(asked))],
    }).toEqual({
      filed: { photo: { contentType: 'image/png', same: true }, files: 1 },
      big: { photo: null, files: 0 },
      methods: ['media:200', 'profile:200'],
      named: ['Acme'],
      maxBytes: [MB5],
    });
  }, 300_000);

  it('a Contact someone changes while the network is asked is left as they made it: not named, no photo; the next message names them and files the photo', async () => {
    const person = someone();
    const bytes = png('meanwhile');
    duringProfile = async () => {
      const { rows } = await r.pools.admin.query<{ contact_id: string }>('SELECT contact_id FROM channel_handles WHERE handle = $1', [person]);
      const id = rows[0]?.contact_id;
      if (id === undefined) throw new Error(`no Contact wrote as ${person}`);
      ok(await rest(r, ADMIN).call('contacts.update', { id, companyName: 'Changed Meanwhile' }), 'changing the Contact while the network is asked');
    };
    const id = await writes(r, 'facebook', page, person, picture(bytes, 'image/png'), 'Mary Somerville');
    const left = await looks(r, id);
    const leftPhoto = await photoOf(r, id);
    await writes(r, 'facebook', page, person, picture(bytes, 'image/png'), 'Mary Somerville');
    const after = await looks(r, id);
    expect({
      hookRan: duringProfile === null,
      left: { named: left.firstName === 'Mary', company: left.companyName, photo: leftPhoto },
      after: { name: [after.firstName, after.lastName], company: after.companyName, photo: await photoOf(r, id, bytes) },
    }).toEqual({
      hookRan: true,
      left: { named: false, company: 'Changed Meanwhile', photo: { photo: null, files: 0 } },
      after: { name: ['Mary', 'Somerville'], company: 'Changed Meanwhile', photo: { photo: { contentType: 'image/png', same: true }, files: 1 } },
    });
  }, 300_000);

  it("a picture that could not be read changes nothing but the name; the person's next message asks again and files it", async () => {
    const person = someone();
    const bytes = png('again');
    failMedia = true;
    const id = await writes(r, 'facebook', page, person, picture(bytes, 'image/png'), 'Emmy Noether');
    const first = { failed: !failMedia, name: (await looks(r, id)).firstName, photo: await photoOf(r, id) };
    await writes(r, 'facebook', page, person, picture(bytes, 'image/png'), 'Emmy Noether');
    expect({ first, then: await photoOf(r, id, bytes) }).toEqual({
      first: { failed: true, name: 'Emmy', photo: { photo: null, files: 0 } },
      then: { photo: { contentType: 'image/png', same: true }, files: 1 },
    });
  }, 300_000);
});

describe("Meta's adapter reading a person's picture", () => {
  function adapter() {
    const http = createFakeHttp();
    const graph = installMetaGraph(http);
    const messaging = metaMessaging({ app: graph.app, network: http, system: h.pools.migrator, pinKey: randomBytes(32), onError: () => undefined });
    const signedIn = graph.pagesSignIn({ pages: [{ name: fresh('Graph Page') }] });
    const p = signedIn.pages[0];
    if (!p) throw new Error('the fake Graph signed in no Page');
    return { http, graph, connector: messaging.connectors.facebook, page: { id: p.id, token: p.token } };
  }

  it("a profile picture whose address is not on Meta's media hosts is never fetched: media answers nothing and the host is sent nothing; one on Meta's host is read", async () => {
    const { http, graph, connector, page } = adapter();
    const served = png('elsewhere');
    const hosts = ['evil.example', 'fbsbx.com.evil.example', 'scontent.cdninstagram.com.evil.example', 'notfbcdn.net'];
    for (const host of hosts) http.route(host, [{ status: 200, body: new Uint8Array(served), headers: { 'content-type': 'image/png' } }]);
    const read = async (pictureAt: string | { bytes: Buffer; mimeType: string }) => {
      const person = graph.person({ account: page.id, firstName: 'Ada', lastName: 'Lovelace', picture: pictureAt });
      const profile = await connector.profile?.({ account: page.id, person, key: page.token });
      const url = profile?.pictureUrl ?? null;
      const got = url === null ? null : await connector.media({ account: page.id, source: { url, fileName: 'picture' }, key: page.token, maxBytes: MB5 }).catch(() => null);
      return { url: url !== null, bytes: got === null ? null : Buffer.from(got.contentBase64, 'base64').equals(typeof pictureAt === 'string' ? served : pictureAt.bytes) };
    };
    const elsewhere: Record<string, unknown> = {};
    for (const host of hosts) elsewhere[host] = await read(`https://${host}/p.png`);
    const meta = await read({ bytes: png('meta'), mimeType: 'image/png' });
    const sentElsewhere = http.requests.filter((q) => hosts.includes(new URL(q.url).hostname)).map((q) => q.url);
    expect({ elsewhere, meta, sentElsewhere }).toEqual({
      elsewhere: Object.fromEntries(hosts.map((host) => [host, { url: true, bytes: null }])),
      meta: { url: true, bytes: true },
      sentElsewhere: [],
    });
  }, 120_000);

  it("a picture over the maxBytes asked is not read; one of exactly that size is", async () => {
    const { graph, connector, page } = adapter();
    const read = async (bytes: Buffer) => {
      const person = graph.person({ account: page.id, firstName: 'Ada', picture: { bytes, mimeType: 'image/jpeg' } });
      const url = (await connector.profile?.({ account: page.id, person, key: page.token }))?.pictureUrl ?? null;
      if (url === null) return 'no address';
      const got = await connector.media({ account: page.id, source: { url, fileName: 'picture' }, key: page.token, maxBytes: MB5 }).catch(() => null);
      return got === null ? null : Buffer.from(got.contentBase64, 'base64').length;
    };
    expect({ over: await read(jpeg(MB5 + 1)), exact: await read(jpeg(MB5)) }).toEqual({ over: null, exact: MB5 });
  }, 120_000);
});
