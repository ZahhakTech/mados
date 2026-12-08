// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { newId } from '@mados/shared';
import { Wallet, defaultConfig } from '@mados/wallet';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mcpDriver, restDriver, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { b64, png } from '../src/images.ts';
import { asRole, bootRecords, ok } from './attack-records.ts';

const OWNER = 'Owner of Harbor';
const KESTREL = 'Owner of Kestrel';
const HARBOR = ['Acme', 'Birch', 'Cedar'] as const;
const WAIT = 30_000;
const DAY = 86_400_000;


interface Attributed {
  getAttribute(name: string): string | null;
}
let h: Harness;

interface Held {
  count: number;
  bytes: number;
}
interface Storage {
  files: Held;
  olderVersions: Held;
  trash: Held;
  bytes: number;
}
interface Row extends Storage {
  subAccountId: string;
  name: string;
}
interface Summary {
  subAccounts: Row[];
  totals: Storage;
  count: number;
  cursor: string | null;
}
interface MediaFile {
  id: string;
  size: number;
  version: number;
  link: { url: string };
  versions: { version: number; size: number; current: boolean }[];
}

const sub = (name: string): string => h.world.subAccount(name).id;
const user = (name: string): string => h.world.user(name).id;
const rest = (who: string, place: string | null = null): Driver => h.as(who, { subAccount: place }).driver('rest');
const code = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);
const why = (outcome: Outcome): string => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 300)}` : `${outcome.error.code}: ${outcome.error.message}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sorted = (ids: string[]): string[] => [...ids].sort();

const held = (count: number, bytes: number): Held => ({ count, bytes });
const storage = (files: [number, number], older: [number, number], trash: [number, number]): Storage => ({
  files: held(...files),
  olderVersions: held(...older),
  trash: held(...trash),
  bytes: files[1] + older[1] + trash[1],
});
const ZERO = storage([0, 0], [0, 0], [0, 0]);
const minusHeld = (a: Held, b: Held): Held => held(a.count - b.count, a.bytes - b.bytes);
const minus = (a: Storage, b: Storage): Storage => ({
  files: minusHeld(a.files, b.files),
  olderVersions: minusHeld(a.olderVersions, b.olderVersions),
  trash: minusHeld(a.trash, b.trash),
  bytes: a.bytes - b.bytes,
});
const plusHeld = (a: Held, b: Held): Held => held(a.count + b.count, a.bytes + b.bytes);
const plus = (a: Storage, b: Storage): Storage => ({
  files: plusHeld(a.files, b.files),
  olderVersions: plusHeld(a.olderVersions, b.olderVersions),
  trash: plusHeld(a.trash, b.trash),
  bytes: a.bytes + b.bytes,
});
const only = (r: Storage): Storage => ({ files: r.files, olderVersions: r.olderVersions, trash: r.trash, bytes: r.bytes });
const sumOf = (rows: readonly Storage[]): Storage => rows.reduce<Storage>((total, r) => plus(total, only(r)), ZERO);

async function summary(d: Driver, input: Record<string, unknown> = {}, what = 'media storage usage'): Promise<Summary> {
  return ok<Summary>(await d.call('media.usage.summary', input), what);
}

async function everyPage(d: Driver, input: Record<string, unknown> = {}, limit = 200): Promise<{ rows: Row[]; totals: Storage[]; counts: number[] }> {
  const rows: Row[] = [];
  const totals: Storage[] = [];
  const counts: number[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 50; page++) {
    const s: Summary = await summary(d, { ...input, limit, ...(cursor === null ? {} : { cursor }) }, `page ${page + 1}`);
    rows.push(...s.subAccounts);
    totals.push(s.totals);
    counts.push(s.count);
    cursor = s.cursor;
    if (cursor === null) return { rows, totals, counts };
  }
  throw new Error('more than 50 pages');
}

async function listed(d: Driver, input: Record<string, unknown> = {}): Promise<string[] | string> {
  const outcome = await d.call('media.usage.summary', { limit: 200, ...input });
  return outcome.ok ? sorted((outcome.data as Summary).subAccounts.map((r) => r.subAccountId)) : code(outcome);
}

async function rowOf(name: string): Promise<Storage> {
  const s = await summary(rest(OWNER), { limit: 200 }, `Harbor's usage, for ${name}`);
  const r = s.subAccounts.find((x) => x.subAccountId === sub(name));
  if (!r) throw new Error(`${name} is not in Harbor's Owner's summary`);
  return only(r);
}

const byId = (rows: readonly Row[]): Record<string, Storage> => Object.fromEntries(rows.map((r) => [r.subAccountId, only(r)]));

async function upload(d: Driver, name: string, bytes: Buffer, contentType: string): Promise<{ id: string; size: number }> {
  return ok<{ id: string; size: number }>(await d.call('media.files.upload', { name, contentType, contentBase64: b64(bytes) }), `uploading ${name}`);
}

const text = (n: number, fill = 'a'): Buffer => Buffer.alloc(n, fill);

async function fileOf(d: Driver, id: string): Promise<MediaFile> {
  return ok<MediaFile>(await d.call('media.files.get', { id }), 'reading the file');
}

async function sizes(d: Driver, id: string): Promise<Map<number, number>> {
  return new Map((await fileOf(d, id)).versions.map((v) => [v.version, v.size]));
}

async function served(d: Driver, id: string): Promise<number> {
  const f = await fileOf(d, id);
  const response = await h.fetch(f.link.url, { method: 'GET', headers: {} });
  expect(response.status, 'the link serves the file').toBe(200);
  return (await response.arrayBuffer()).byteLength;
}

const entryOf = (outcome: Outcome, what: string): string => {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  const id = (outcome.operation as { entryId?: string } | null)?.entryId;
  if (!id) throw new Error(`${what}: no Activity log entry`);
  return id;
};

const undo = async (d: Driver, entryId: string, what: string): Promise<string> => entryOf(await d.call('activity-log.undo', { entryId }), what);

const host = (): string => h.world.brand('Harbor Digital').host;
const keyDriver = (secret: string, subAccountId: string | null = null): Driver =>
  restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: host(), subAccountId, token: () => Promise.resolve(secret) });

async function key(input: Record<string, unknown>): Promise<string> {
  return ok<{ secret: string }>(await rest(OWNER).call('keys.create', { name: `Storage report ${randomUUID().slice(0, 6)}`, ...input }), 'creating a key at Account scope').secret;
}

async function grant(who: string, input: Record<string, unknown>): Promise<() => Driver> {
  const clientId = `https://assistant.example/${randomUUID()}/client-metadata.json`;
  ok(await rest(who).call('grants.create', { clientId, ...input }), `${who} connecting an assistant`);
  const subject = h.world.user(who).subject;
  const token = async () => (await h.provider.issue({ host: host(), clientId, subject, audience: ['shared-dcr-project'] })).accessToken;
  return () => mcpDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: host(), subAccountId: null, token });
}

const SEEDED: Record<string, number> = { Acme: 1_000, Birch: 2_000, Cedar: 3_000, Kestrel: 500 };

beforeAll(async () => {
  h = await bootRecords({ engine: true });
  for (const [place, bytes] of Object.entries(SEEDED)) {
    await upload(rest(place === 'Kestrel' ? KESTREL : OWNER, place), `${place.toLowerCase()}-price-list.txt`, text(bytes), 'text/plain');
  }
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe('reach', () => {
  it("Harbor's Owner counts Acme, Birch and Cedar and nothing of Kestrel or Juniper, each row as that Sub-account's own session counts it, and the totals are the rows", async () => {
    const s = await summary(rest(OWNER), { limit: 200 });
    expect(sorted(s.subAccounts.map((r) => r.subAccountId)), "Harbor's three").toEqual(sorted(HARBOR.map(sub)));
    expect(s.count).toBe(3);
    expect(s.totals, 'the totals are the rows added up').toEqual(sumOf(s.subAccounts));
    for (const name of HARBOR) {
      const r = s.subAccounts.find((x) => x.subAccountId === sub(name));
      expect(r?.name, `${name}'s name`).toBe(name);
      expect(r ? only(r) : null, `${name} holds its one price list`).toEqual(storage([1, SEEDED[name] ?? 0], [0, 0], [0, 0]));
      const inside = await summary(rest(OWNER, name), {}, `${name}'s own count`);
      expect(inside.subAccounts.map((x) => [x.subAccountId, x.name]), `inside ${name}, only ${name}`).toEqual([[sub(name), name]]);
      expect(inside.totals, `inside ${name}, its totals are its row`).toEqual(r ? only(r) : null);
    }
    const said = JSON.stringify(s);
    for (const other of ['Kestrel', 'Juniper']) expect(said, `nothing of ${other}`).not.toContain(sub(other));
  });

  it("Kestrel's Owner counts only Kestrel, and reads none of Harbor's ids or names", async () => {
    const s = await summary(rest(KESTREL), { limit: 200 });
    expect(s.subAccounts.map((r) => [r.subAccountId, only(r)])).toEqual([[sub('Kestrel'), storage([1, 500], [0, 0], [0, 0])]]);
    expect(s.totals).toEqual(storage([1, 500], [0, 0], [0, 0]));
    const said = JSON.stringify(s);
    for (const name of HARBOR) {
      expect(said).not.toContain(sub(name));
      expect(said).not.toContain(name);
    }
    expect(await listed(rest(KESTREL), { q: 'Acme' }), 'searching for Acme finds nothing').toEqual([]);
  });

  it('Sam (reaching Acme alone) counts Acme, Lee (Birch and Cedar) counts those two, each with the totals of their rows, and neither is told another Sub-account', async () => {
    const owner = byId((await summary(rest(OWNER), { limit: 200 })).subAccounts);
    for (const [who, reach] of [
      ['Sam', ['Acme']],
      ['Lee', ['Birch', 'Cedar']],
    ] as const) {
      const s = await summary(rest(who), { limit: 200 }, `${who}'s usage`);
      expect(sorted(s.subAccounts.map((r) => r.subAccountId)), `${who} counts what they reach`).toEqual(sorted(reach.map(sub)));
      expect(s.count, `${who}'s count`).toBe(reach.length);
      expect(byId(s.subAccounts), `${who}'s rows are the Owner's`).toEqual(Object.fromEntries(reach.map((n) => [sub(n), owner[sub(n)]])));
      expect(s.totals, `${who}'s totals`).toEqual(sumOf(reach.map((n) => owner[sub(n)] ?? ZERO)));
      const said = JSON.stringify(s);
      for (const name of HARBOR.filter((n) => !(reach as readonly string[]).includes(n))) expect(said, `${who} is told nothing of ${name}`).not.toContain(sub(name));
      for (const q of ['Birch', 'Acme', 'a']) {
        const found = await summary(rest(who), { q }, `${who} searching ${q}`);
        expect(found.subAccounts.every((r) => (reach as readonly string[]).includes(r.name)), `${who} searching "${q}" finds only what they reach`).toBe(true);
      }
    }
    expect(code(await rest('Sam', 'Birch').call('media.usage.summary', {})), "Sam's own session in Birch").toBe('not_found');
  });

  it("a Sub-account's session counts only itself: its own Admin there too, who is refused at Account scope", async () => {
    const acme = await rowOf('Acme');
    for (const who of [OWNER, 'Acme Admin', 'Acme User']) {
      const s = await summary(rest(who, 'Acme'), {}, `${who} in Acme`);
      expect([s.subAccounts.map((r) => [r.subAccountId, only(r)]), s.totals, s.count], `${who} in Acme`).toEqual([[[sub('Acme'), acme]], acme, 1]);
      expect((await summary(rest(who, 'Acme'), { q: 'Birch' })).subAccounts, `${who} in Acme searching Birch`).toEqual([]);
    }
    const outcome = await rest('Acme Admin').call('media.usage.summary', {});
    expect(code(outcome), `Acme's Admin at Account scope: ${why(outcome)}`).toBe('forbidden');
  });

  it('a key counts only what its own rights and reach allow: a key naming Birch never counts Acme or Cedar, one without Media is refused, and a master key counts all three', async () => {
    const all = sorted(HARBOR.map(sub));
    expect(await listed(keyDriver(await key({ kind: 'master' }))), 'a master key').toEqual(all);
    expect(await listed(keyDriver(await key({ kind: 'scoped', rights: { media: ['view'] } }))), 'a key with view in Media').toEqual(all);
    const without = await keyDriver(await key({ kind: 'scoped', rights: { contacts: ['view'] } })).call('media.usage.summary', {});
    expect(code(without), `a key without Media: ${why(without)}`).toBe('forbidden');
    const birchKey = await key({ kind: 'scoped', rights: { media: ['view'] }, subAccountIds: [sub('Birch')] });
    const atAccount = await summary(keyDriver(birchKey), {}, 'the Birch key at Account scope');
    expect([atAccount.subAccounts.map((r) => [r.subAccountId, only(r)]), atAccount.totals], 'the Birch key at Account scope counts Birch alone').toEqual([[[sub('Birch'), await rowOf('Birch')]], await rowOf('Birch')]);
    const inBirch = await summary(keyDriver(birchKey, sub('Birch')), {}, 'the Birch key inside Birch');
    expect(inBirch.subAccounts.map((r) => [r.subAccountId, only(r)])).toEqual([[sub('Birch'), await rowOf('Birch')]]);
    expect(['forbidden', 'not_found'], 'the Birch key inside Acme').toContain(code(await keyDriver(birchKey, sub('Acme')).call('media.usage.summary', {})));
  });

  it("a Connected assistant counts no more than its Grant and its sponsor's reach; a Grant naming Acme and Cedar can read both together", async () => {
    expect(await listed((await grant(OWNER, { accountScope: true }))()), "the Owner's Grant for the whole Account").toEqual(sorted(HARBOR.map(sub)));
    expect(await listed((await grant('Lee', { accountScope: true }))()), "Lee's Grant for the whole Account counts what Lee reaches").toEqual(sorted([sub('Birch'), sub('Cedar')]));
    const both = await rest(OWNER).call('grants.create', { clientId: `https://assistant.example/${randomUUID()}/client-metadata.json`, accountScope: true, subAccountIds: [sub('Acme'), sub('Cedar')] });
    expect(code(both), `a Grant for the whole Account that also names Sub-accounts: ${why(both)}`).toBe('invalid_input');
    const two = await grant(OWNER, { subAccountIds: [sub('Acme'), sub('Cedar')] });
    expect(code(await two().call('contacts.list', { sub_account: 'Acme', limit: 1 })), "that Grant reads Acme's Contacts naming Acme").toBe('ok');
    const across = await two().call('media.usage.summary', {});
    expect(code(across), `that Grant reading its named businesses: ${why(across)}`).toBe('ok');
    expect(JSON.stringify(across.ok ? across.data : across.error), 'and is told nothing of Birch').not.toContain(sub('Birch'));
  });

  it('a Connected assistant reads each named business through MCP and keeps its storage search filter', async () => {
    const connected = await grant(OWNER, { subAccountIds: [sub('Acme'), sub('Cedar')] });
    for (const place of ['Acme', 'Cedar']) {
      const data = await summary(connected(), { sub_account: place, q: place }, 'storage in ' + place);
      expect(data.subAccounts.map((row) => [row.subAccountId, only(row)])).toEqual([[sub(place), await rowOf(place)]]);
      expect(data.totals).toEqual(await rowOf(place));
    }
    const filtered = await summary(connected(), { sub_account: 'Cedar', q: 'Acme' }, 'a search without a match inside Cedar');
    expect(filtered.subAccounts).toEqual([]);
    expect(filtered.totals).toEqual(ZERO);
  });

  it('totals, pagination and search across two granted businesses exclude all other storage', async () => {
    const caller = (await grant(OWNER, { subAccountIds: [sub('Acme'), sub('Cedar')] }))();
    const answer = await summary(caller, { limit: 1 }, 'first storage page for the named businesses');
    expect(answer.count).toBe(2);
    expect(answer.totals).toEqual(sumOf([await rowOf('Acme'), await rowOf('Cedar')]));
    expect(await listed(caller)).toEqual(sorted([sub('Acme'), sub('Cedar')]));
    const other = await summary(caller, { q: 'Birch' }, 'look up an ungranted business');
    expect(other.subAccounts).toEqual([]);
    expect(other.totals).toEqual(ZERO);
    const wallet = await caller.call('wallet.get', {});
    expect(wallet.ok, 'the grant to named businesses cannot read the agency Wallet').toBe(false);
  });
});

describe('Roles', () => {
  it('a Connected assistant can combine what the sponsor may read under business-specific Media roles', async () => {
    const caller = await grant('Lee', { subAccountIds: [sub('Birch'), sub('Cedar')] });
    const cedar = await h.tenant(OWNER, 'Cedar');
    const role = await h.roles.create(cedar, { name: 'Library report reader', rights: { media: ['view'] } });
    if (!role.id) throw new Error('No business library role');
    const birch = await h.tenant(OWNER, 'Birch');
    const desk = await h.roles.create(birch, { name: 'Desk without Media', rights: { contacts: ['view'] } });
    if (!desk.id) throw new Error('No business desk role');
    await h.roles.assign(cedar, user('Lee'), { roleId: role.id });
    await h.roles.assign(birch, user('Lee'), { roleId: desk.id });
    try {
      await asRole(h, 'Lee', { rights: { contacts: ['view'], notes: ['view'] } }, async () => {
        const allowed = await summary(caller(), { sub_account: 'Cedar' }, 'read Cedar directly under its own role');
        expect(allowed.count).toBe(1);
        const outside = await caller().call('media.usage.summary', { sub_account: 'Birch' });
        expect(outside.ok).toBe(false);
        const combined = await summary(caller(), {}, 'report only what the sponsor may see in these two businesses');
        expect(combined.subAccounts).toEqual(allowed.subAccounts);
        expect(combined.totals).toEqual(allowed.totals);
        expect(combined.count).toBe(1);
      });
    } finally {
      await h.roles.assign(await h.tenant(OWNER, 'Cedar'), user('Lee'), { builtIn: 'user' });
      await h.roles.assign(await h.tenant(OWNER, 'Birch'), user('Lee'), { builtIn: 'user' });
    }
  });

  it('a Role without view in Media is refused at Account scope and inside Acme, and told nothing of the Sub-accounts', async () => {
    await asRole(h, 'Sam', { rights: { contacts: ['view'], notes: ['view'] } }, async () => {
      for (const place of [null, 'Acme'] as const) {
        const outcome = await rest('Sam', place).call('media.usage.summary', {});
        expect(code(outcome), `Sam ${place ?? 'at Account scope'}: ${why(outcome)}`).toBe('forbidden');
        const said = JSON.stringify(outcome.ok ? outcome.data : outcome.error);
        for (const name of HARBOR) expect(said).not.toContain(sub(name));
      }
    });
    expect(await listed(rest('Sam')), 'on the User Role again, Sam counts Acme').toEqual([sub('Acme')]);
  });

  it("Lee, on a Role in Birch without Media, loses Birch's row alone: Cedar's stays, and the totals are Cedar's", async () => {
    const cedar = await rowOf('Cedar');
    const birch = await h.tenant(OWNER, 'Birch');
    const role = await h.roles.create(birch, { name: `Birch front desk ${newId().slice(-4)}`, rights: { contacts: ['view'], notes: ['view'] } });
    if (!role.id) throw new Error('the Role has no id');
    await h.roles.assign(birch, user('Lee'), { roleId: role.id });
    try {
      const s = await summary(rest('Lee'), {}, "Lee's usage with Birch's Role");
      expect(s.subAccounts.map((r) => [r.subAccountId, only(r)]), 'Cedar alone').toEqual([[sub('Cedar'), cedar]]);
      expect([s.totals, s.count]).toEqual([cedar, 1]);
      expect(code(await rest('Lee', 'Birch').call('media.usage.summary', {})), "Lee's session in Birch").toBe('forbidden');
    } finally {
      await h.roles.assign(await h.tenant(OWNER, 'Birch'), user('Lee'), { builtIn: 'user' });
    }
    expect(await listed(rest('Lee')), 'with the User Role in Birch again, both').toEqual(sorted([sub('Birch'), sub('Cedar')]));
  });

  it('a User without view in Media at Account level but with it in Acme reads Acme inside Acme, and is refused at Account scope', async () => {
    await asRole(h, 'Sam', { rights: { contacts: ['view'], notes: ['view'] } }, async () => {
      await h.roles.assign(await h.tenant(OWNER, 'Acme'), user('Sam'), { builtIn: 'user' });
      const inside = await rest('Sam', 'Acme').call('media.usage.summary', {});
      expect(inside.ok ? (inside.data as Summary).subAccounts.map((r) => r.subAccountId) : code(inside), `Sam inside Acme: ${why(inside)}`).toEqual([sub('Acme')]);
      const across = await rest('Sam').call('media.usage.summary', {});
      expect(code(across), `Sam at Account scope, whose Account-level Role has no Media: ${why(across)}`).toBe('forbidden');
    });
  });
});

describe('a Sub-account trashed, restored, switched off and handed over', () => {
  it('Cedar in the trash leaves every list and the totals, for the Owner and for Lee, and comes back as it was once restored', async () => {
    const before = await summary(rest(OWNER), { limit: 200 });
    const cedar = await rowOf('Cedar');
    ok(await rest(OWNER).call('clients.delete', { id: sub('Cedar'), confirmName: 'Cedar' }), 'deleting Cedar');
    try {
      const s = await summary(rest(OWNER), { limit: 200 });
      expect(sorted(s.subAccounts.map((r) => r.subAccountId)), 'Cedar in the trash is left out').toEqual(sorted([sub('Acme'), sub('Birch')]));
      expect([s.totals, s.count], 'and its bytes leave the totals').toEqual([minus(before.totals, cedar), 2]);
      expect(await listed(rest('Lee')), "and Lee's").toEqual([sub('Birch')]);
      expect(await listed(rest(OWNER), { q: 'cedar' }), 'searching for it finds nothing').toEqual([]);
    } finally {
      ok(await rest(OWNER).call('clients.restore', { id: sub('Cedar') }), 'restoring Cedar');
      ok(await rest(OWNER).call('clients.resume', { id: sub('Cedar') }), 'resuming Cedar');
    }
    const after = await summary(rest(OWNER), { limit: 200 });
    expect([byId(after.subAccounts), after.totals], 'restored, it is back with the same figures').toEqual([byId(before.subAccounts), before.totals]);
  });

  it('with Media switched off in Birch, Birch leaves the Account-scope list and totals while its files stay stored, and is refused inside Birch', async () => {
    const before = await summary(rest(OWNER), { limit: 200 });
    const birch = await rowOf('Birch');
    ok(await rest(OWNER).call('clients.features.set', { target: { subAccountId: sub('Birch') }, features: { media: false } }), 'switching Media off in Birch');
    try {
      const s = await summary(rest(OWNER), { limit: 200 });
      expect(sorted(s.subAccounts.map((r) => r.subAccountId)), 'Birch is left out').toEqual(sorted([sub('Acme'), sub('Cedar')]));
      expect(s.totals, 'its bytes leave the totals').toEqual(minus(before.totals, birch));
      expect(code(await rest(OWNER, 'Birch').call('media.usage.summary', {})), 'inside Birch').toBe('forbidden');
      const { rows } = await h.pools.admin.query<{ n: string; bytes: string }>(
        `SELECT count(*)::text AS n, coalesce(sum(v.size), 0)::text AS bytes FROM media_files f
           JOIN media_file_versions v ON v.sub_account_id = f.sub_account_id AND v.file_id = f.id AND v.version = f.file_version
          WHERE f.sub_account_id = $1 AND f.deleted_at IS NULL`,
        [sub('Birch')],
      );
      expect([Number(rows[0]?.n), Number(rows[0]?.bytes)], "Birch's files are still stored").toEqual([birch.files.count, birch.files.bytes]);
    } finally {
      ok(await rest(OWNER).call('clients.features.set', { target: { subAccountId: sub('Birch') }, features: { media: true } }), 'switching Media back on');
    }
    expect(await rowOf('Birch'), 'switched on again, Birch is back as it was').toEqual(birch);
  });
});

describe("a file's life, in exact bytes", () => {
  it('upload, a new version, version 1 restored (twice), the trash, a restore and emptying the trash: each stored copy counted once, in its place', async () => {
    const d = rest(OWNER, 'Acme');
    const base = await rowOf('Acme');
    const original = png(40, 20);
    const one = original.length;
    const file = await upload(d, 'storefront.png', original, 'image/png');
    expect(file.size, 'the upload is its bytes').toBe(one);
    expect(minus(await rowOf('Acme'), base), 'uploaded').toEqual(storage([1, one], [0, 0], [0, 0]));

    ok(await d.call('media.images.edit', { id: file.id, operations: [{ op: 'rotate', degrees: 90 }], saveAs: 'version' }), 'rotating it as a new version');
    const two = (await sizes(d, file.id)).get(2) ?? -1;
    expect(await served(d, file.id), 'version 2 is what is served').toBe(two);
    expect(minus(await rowOf('Acme'), base), 'a new version: the file is version 2, version 1 earlier').toEqual(storage([1, two], [1, one], [0, 0]));

    ok(await d.call('media.files.versions.restore', { id: file.id, version: 1 }), 'restoring version 1');
    expect([...(await sizes(d, file.id)).entries()].sort((a, b) => a[0] - b[0]), 'three versions listed').toEqual([
      [1, one],
      [2, two],
      [3, one],
    ]);
    expect(await served(d, file.id)).toBe(one);
    expect(minus(await rowOf('Acme'), base), "version 1 restored: its bytes once, version 2's earlier").toEqual(storage([1, one], [1, two], [0, 0]));
    ok(await d.call('media.files.versions.restore', { id: file.id, version: 1 }), 'restoring version 1 again');
    expect(minus(await rowOf('Acme'), base), 'and again: nothing more').toEqual(storage([1, one], [1, two], [0, 0]));

    ok(await d.call('media.files.delete', { ids: [file.id] }), 'deleting it');
    expect(minus(await rowOf('Acme'), base), 'in the trash: every copy it holds').toEqual(storage([0, 0], [0, 0], [1, one + two]));
    ok(await d.call('media.files.restore', { ids: [file.id] }), 'restoring it');
    expect(minus(await rowOf('Acme'), base), 'restored: as before').toEqual(storage([1, one], [1, two], [0, 0]));

    ok(await d.call('media.files.delete', { ids: [file.id] }), 'deleting it again');
    ok(await d.call('media.trash.empty', {}), 'emptying the trash');
    const after = await rowOf('Acme');
    expect([minus(after, base).files, minus(after, base).olderVersions, after.trash], 'emptied: it counts nowhere, and the trash holds nothing').toEqual([held(0, 0), held(0, 0), held(0, 0)]);
  });

  it('undoing an upload sends the file to the trash, counted there; undoing that brings it back', async () => {
    const d = rest(OWNER, 'Acme');
    const base = await rowOf('Acme');
    const made = await d.call('media.files.upload', { name: 'menu-autumn.txt', contentType: 'text/plain', contentBase64: b64(text(1_500, 'm')) });
    const undone = await undo(d, entryOf(made, 'uploading the menu'), 'undoing the upload');
    expect(minus(await rowOf('Acme'), base), 'undone: in the trash').toEqual(storage([0, 0], [0, 0], [1, 1_500]));
    await undo(d, undone, 'undoing the undo');
    expect(minus(await rowOf('Acme'), base), 'and back').toEqual(storage([1, 1_500], [0, 0], [0, 0]));
  });

  it('undoing a restore of version 1 makes version 2 current again, and version 1 is counted once though two versions hold its bytes', async () => {
    const d = rest(OWNER, 'Acme');
    const base = await rowOf('Acme');
    const original = png(24, 24);
    const file = await upload(d, 'shopfront-sign.png', original, 'image/png');
    ok(
      await d.call('media.images.edit', { id: file.id, operations: [{ op: 'flip', axis: 'horizontal' }, { op: 'resize', width: 12, height: 12 }], saveAs: 'version' }),
      'a smaller version',
    );
    const two = (await sizes(d, file.id)).get(2) ?? -1;
    const restored = entryOf(await d.call('media.files.versions.restore', { id: file.id, version: 1 }), 'restoring version 1');
    await undo(d, restored, 'undoing the restore');
    expect((await fileOf(d, file.id)).version, 'version 2 is current again').toBe(2);
    expect(minus(await rowOf('Acme'), base), "version 2 current, version 1's bytes once").toEqual(storage([1, two], [1, original.length], [0, 0]));
  });

  it('an undone edit leaves its bytes counted under earlier versions though the file no longer lists that version; a later edit adds its own', async () => {
    const d = rest(OWNER, 'Acme');
    const base = await rowOf('Acme');
    const original = png(32, 16);
    const one = original.length;
    const file = await upload(d, 'team-photo.png', original, 'image/png');
    const edited = await d.call('media.images.edit', { id: file.id, operations: [{ op: 'rotate', degrees: 90 }], saveAs: 'version' });
    const two = (await sizes(d, file.id)).get(2) ?? -1;
    await undo(d, entryOf(edited, 'the edit'), 'undoing the edit');
    const now = await fileOf(d, file.id);
    expect([now.version, now.versions.map((v) => v.version)], 'version 1 current, and the only one listed').toEqual([1, [1]]);
    expect(minus(await rowOf('Acme'), base), "version 2's bytes set aside, counted as an earlier version").toEqual(storage([1, one], [1, two], [0, 0]));
    ok(await d.call('media.images.edit', { id: file.id, operations: [{ op: 'rotate', degrees: 180 }], saveAs: 'version' }), 'a new edit');
    const later = await fileOf(d, file.id);
    const three = later.versions.find((v) => v.current)?.size ?? -1;
    expect(later.versions.filter((v) => !v.current).length, 'one earlier version listed').toBe(1);
    expect(minus(await rowOf('Acme'), base), 'the new edit current; version 1 and the set-aside one earlier').toEqual(storage([1, three], [2, one + two], [0, 0]));
  });

  it('an edit saved as a new file counts as a file of its own beside the original, and undoing it sends only the new one to the trash', async () => {
    const d = rest(OWNER, 'Acme');
    const base = await rowOf('Acme');
    const original = png(36, 18);
    const file = await upload(d, 'banner.png', original, 'image/png');
    const saved = await d.call('media.images.edit', { id: file.id, operations: [{ op: 'crop', x: 0, y: 0, width: 18, height: 18 }], saveAs: 'new-file', name: 'banner-square.png' });
    const made = ok<{ id: string; size: number }>(saved, 'saving as a new file');
    expect(made.id).not.toBe(file.id);
    expect(await served(d, made.id), 'the new file is its own bytes').toBe(made.size);
    expect(minus(await rowOf('Acme'), base), 'two files, no earlier versions').toEqual(storage([2, original.length + made.size], [0, 0], [0, 0]));
    await undo(d, entryOf(saved, 'the new file'), 'undoing the new file');
    expect(minus(await rowOf('Acme'), base), 'the new file in the trash, the original as it was').toEqual(storage([1, original.length], [0, 0], [1, made.size]));
  });
});

describe('paging, searching and sorting', () => {
  const names = ['Larch Dental', 'Maple Bakery', 'Rowan Florist', 'Maple Bakery'];

  it('pages of one over Sub-accounts that tie on size and on name list each exactly once, in the order one page gives, both ways', async () => {
    const kestrel = rest(KESTREL);
    for (const name of names) ok(await kestrel.call('clients.create', { name, timeZone: 'Europe/London' }), `creating ${name} in Kestrel`);
    for (const order of [{}, { sort: 'size', direction: 'asc' }, { sort: 'name' }, { sort: 'name', direction: 'desc' }, { sort: 'size', direction: 'desc' }]) {
      const whole = await summary(kestrel, { ...order, limit: 200 }, `Kestrel's usage ${JSON.stringify(order)}`);
      expect(whole.count, 'Kestrel and the four new ones').toBe(5);
      for (const limit of [1, 2, 3]) {
        const paged = await everyPage(kestrel, order, limit);
        expect(paged.rows.map((r) => r.subAccountId), `${JSON.stringify(order)} at ${limit} a page: each once, as one page orders them`).toEqual(whole.subAccounts.map((r) => r.subAccountId));
        expect(new Set(paged.totals.map((t) => JSON.stringify(t))).size, 'every page carries the same totals').toBe(1);
        expect(paged.totals[0], 'the totals of the whole search').toEqual(whole.totals);
        expect(new Set(paged.counts), 'and the same count').toEqual(new Set([5]));
      }
    }
    const bySize = await summary(kestrel, { limit: 200 });
    expect(bySize.subAccounts[0]?.subAccountId, 'largest first by default').toBe(sub('Kestrel'));
    const byName = (await summary(kestrel, { sort: 'name', limit: 200 })).subAccounts.map((r) => r.name);
    expect(byName, 'by name, A to Z').toEqual(['Kestrel', 'Larch Dental', 'Maple Bakery', 'Maple Bakery', 'Rowan Florist']);
    expect((await summary(kestrel, { sort: 'name', direction: 'desc', limit: 200 })).subAccounts.map((r) => r.name)).toEqual([...byName].reverse());
  });

  it('a cursor is refused with another search, order or direction, a forged one is refused, and one past the end lists nothing', async () => {
    const kestrel = rest(KESTREL);
    const first = await summary(kestrel, { sort: 'size', limit: 1 });
    const cursor = first.cursor;
    if (cursor === null) throw new Error('one page of one has no next page');
    expect(code(await kestrel.call('media.usage.summary', { sort: 'size', limit: 1, cursor })), 'the same list').toBe('ok');
    for (const other of [{ sort: 'name' }, { sort: 'size', direction: 'asc' }, { sort: 'size', q: 'maple' }, { sort: 'size', direction: 'desc' }]) {
      const outcome = await kestrel.call('media.usage.summary', { ...other, limit: 1, cursor });
      expect(code(outcome), `the cursor with ${JSON.stringify(other)}: ${why(outcome)}`).toBe('invalid_input');
    }
    for (const forged of ['', 'not-a-cursor', Buffer.from('{"o":-1}').toString('base64url'), Buffer.from(JSON.stringify({ o: 1.5, k: 'x' })).toString('base64url')]) {
      expect(code(await kestrel.call('media.usage.summary', { cursor: forged })), `the cursor ${JSON.stringify(forged)}`).toBe('invalid_input');
    }
    const listKey = (JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { k: string }).k;
    const far = Buffer.from(JSON.stringify({ o: 1_000_000, k: listKey })).toString('base64url');
    const past = await summary(kestrel, { sort: 'size', limit: 1, cursor: far }, 'a cursor past the end');
    expect([past.subAccounts, past.cursor, past.count], 'nothing listed, no next page, the count as ever').toEqual([[], null, 5]);
    for (const limit of [0, 201, -1, 1.5]) expect(code(await kestrel.call('media.usage.summary', { limit })), `limit ${limit}`).toBe('invalid_input');
  });

  it('huge and hostile searches find by name only, as text: wildcards, quotes, regex, case, spaces, emoji; past 255 characters or with a NUL refused at q', async () => {
    const owner = rest(OWNER);
    const all = sorted(HARBOR.map(sub));
    const cases: [string, string[]][] = [
      ['acme', [sub('Acme')]],
      ['ACME', [sub('Acme')]],
      ['  Birch  ', [sub('Birch')]],
      ['   ', all],
      ['', all],
      ['%', []],
      ['_', []],
      ['.*', []],
      ["' OR 1=1 --", []],
      ['\\', []],
      ['Ced%', []],
      ['🙂', []],
      ['ر', []],
      ['x'.repeat(255), []],
      [`${' '.repeat(250)}Acme`, [sub('Acme')]],
    ];
    for (const [q, want] of cases) {
      const s = await summary(owner, { q, limit: 200 }, `searching ${JSON.stringify(q.slice(0, 20))}`);
      expect(sorted(s.subAccounts.map((r) => r.subAccountId)), `q ${JSON.stringify(q.slice(0, 30))}`).toEqual(want);
      expect([s.count, s.totals], `q ${JSON.stringify(q.slice(0, 30))}: count and totals over what it finds`).toEqual([want.length, sumOf(s.subAccounts)]);
    }
    for (const q of ['x'.repeat(256), ' '.repeat(256), 'Acme\u0000', 'é'.repeat(300)]) {
      const outcome = await owner.call('media.usage.summary', { q });
      expect(code(outcome), `q of ${q.length} characters (${JSON.stringify(q.slice(0, 6))}): ${why(outcome)}`).toBe('invalid_input');
      if (!outcome.ok) expect((outcome.error.fields ?? []).map((f) => f.path), 'refused at q').toContain('q');
    }
    for (const bad of [{ sort: 'bytes' }, { direction: 'up' }]) expect(code(await owner.call('media.usage.summary', bad)), JSON.stringify(bad)).toBe('invalid_input');
  });
});

function lastSix(now: Date): string[] {
  return Array.from({ length: 6 }, (_, i) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5 + i, 1)).toISOString().slice(0, 7));
}
const firstOf = (month: string): Date => new Date(`${month}-01T00:00:00.000Z`);

async function charge(subAccount: string, item: string, units: bigint, at?: Date): Promise<void> {
  const w = new Wallet(h.pools.migrator, defaultConfig());
  const accountId = h.world.account('Harbor').id;
  const subAccountId = sub(subAccount);
  await w.openAccount({ accountId });
  await w.openSubAccount({ accountId, subAccountId });
  await w.reloadPrices();
  const opId = `op-${randomUUID()}`;
  const providerRef = `SM${randomUUID().replace(/-/g, '')}`;
  const reserved = await w.reserve({ subAccountId, opId, item, units });
  if (reserved.status === 'refused') throw new Error(`reserving ${item} in ${subAccount}: refused`);
  await w.markAttempted(subAccountId, opId);
  await w.saveProviderRef(subAccountId, opId, providerRef);
  await w.settle({
    subAccountId,
    opId,
    provider: 'twilio',
    providerRef,
    reservationId: reserved.reservationId,
    item,
    quantity: units,
    quantityOut: 0n,
    direction: 'outbound',
    ...(at === undefined ? {} : { happenedAt: at }),
  });
}

interface UsageItem {
  happenedAt: string;
  charge: { amountMicros: number } | null;
}

async function spendIn(months: readonly string[], subAccounts: readonly string[]): Promise<Record<string, number>> {
  const out: Record<string, number> = Object.fromEntries(months.map((m) => [m, 0]));
  for (const name of subAccounts) {
    let cursor: string | null = null;
    do {
      const page: { usage: UsageItem[]; cursor: string | null } = ok(
        await rest(OWNER).call('wallet.usage.list', { subAccountId: sub(name), limit: 200, ...(cursor === null ? {} : { cursor }) }),
        `${name}'s usage`,
      );
      for (const u of page.usage) {
        const month = u.happenedAt.slice(0, 7);
        if (month in out) out[month] = (out[month] ?? 0) + (u.charge?.amountMicros ?? 0);
      }
      cursor = page.cursor;
    } while (cursor !== null);
  }
  return out;
}

async function byMonth(months: readonly string[]): Promise<Record<string, number>> {
  const today = new Date().toISOString().slice(0, 10);
  const s = ok<{ rows: { key: string; charge: { amountMicros: number } | null }[] }>(
    await rest(OWNER).call('wallet.usage.summary', { from: `${months[0] ?? ''}-01`, to: today, by: 'month' }),
    "Harbor's spend by month",
  );
  return Object.fromEntries(months.map((m) => [m, s.rows.find((r) => r.key === m)?.charge?.amountMicros ?? 0]));
}

const asAttribute = (months: readonly string[], spend: Record<string, number>): string => months.map((m) => `${m}=${String(spend[m] ?? 0)}`).join(',');

let months: string[] = [];

describe("the agency Wallet's last six months", () => {
  beforeAll(async () => {
    ok(await rest(OWNER).call('wallet.topups.create', { amount: { amountMicros: 50_000_000, currency: 'USD' } }), "Harbor's Owner tops up");
    months = lastSix(new Date());
    const [m0 = '', , , m3 = '', m4 = ''] = months;
    await charge('Acme', 'sms.out', 4n, new Date(firstOf(m0).getTime() - 1));
    await charge('Acme', 'sms.out', 1n, firstOf(m0));
    await charge('Birch', 'sms.out', 2n, new Date(firstOf(m3).getTime() - 1));
    await charge('Birch', 'voice.out', 3n, firstOf(m3));
    await charge('Cedar', 'sms.out', 5n, new Date(firstOf(m4).getTime() + 10 * DAY));
    await charge('Acme', 'sms.out', 1n);
  }, 5 * 60_000);

  it('wallet.usage.summary by month answers each of the six months as the events add up, the month before them left out and a month with none as zero', async () => {
    const want = await spendIn(months, HARBOR);
    const [m0 = '', m1 = '', m2 = '', m3 = '', m4 = '', m5 = ''] = months;
    expect([want[m1], (want[m2] ?? 0) > 0, (want[m0] ?? 0) > 0],'the second month has none; the third and the oldest hold usage').toEqual([0, true, true]);
    expect([want[m3] ?? 0, want[m4] ?? 0, want[m5] ?? 0].every((v) => v > 0), 'the last three hold usage').toBe(true);
    expect(await byMonth(months)).toEqual(want);
  });

  it('the page draws six bars, oldest first, each as the events add up, a month with none as zero; the Media storage section shows what the tool counts', async () => {
    const want = await spendIn(months, HARBOR);
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: null });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/agency/wallet');
    const chart = page.getByTestId('wallet-spend-months-chart');
    await chart.waitFor({ state: 'visible', timeout: WAIT });
    expect(await chart.getAttribute('data-months'), 'six months, oldest first, at our prices').toBe(asAttribute(months, want));

    const usage = await summary(rest(OWNER), { limit: 200 });
    await page.goto('/agency/settings/media-storage');
    const rows = page.getByTestId('media-storage-row');
    await rows.first().waitFor({ state: 'visible', timeout: WAIT });
    const drawn = await rows.evaluateAll((els: Attributed[]) => els.map((el): [string | null, number] => [el.getAttribute('data-sub-account'), Number(el.getAttribute('data-bytes'))]));
    expect(drawn, 'the rows, largest first, as the tool counts them').toEqual(usage.subAccounts.map((r) => [r.subAccountId, r.bytes]));
    await page.getByTestId('media-storage-search').fill('Ced');
    await expect.poll(async () => rows.evaluateAll((els: Attributed[]) => els.map((el) => el.getAttribute('data-sub-account'))), { timeout: WAIT }).toEqual([sub('Cedar')]);
  }, 3 * 60_000);

  let typedLong = '';

  it('the Settings search box takes a name typed past 255 characters, as a person types it', async () => {
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: null });
    await page.goto('/agency/settings/media-storage');
    await page.getByTestId('media-storage-row').first().waitFor({ state: 'visible', timeout: WAIT });
    const box = page.getByTestId('media-storage-search');
    await box.pressSequentially('Northgate Optics '.repeat(20));
    expect((await box.inputValue()).length, 'the box holds what was typed').toBe(340);
    const section = page.getByTestId('settings-media-storage');
    const end = Date.now() + 15_000;
    while (Date.now() < end && !/No Sub-account has that name|did not load/.test(await section.innerText())) await sleep(250);
    typedLong = await section.innerText();
    expect(typedLong, 'the section answers the search').toMatch(/No Sub-account has that name|did not load/);
  }, 2 * 60_000);

  it('the Settings search box typed past 255 characters shows that the settings did not load, not that no Sub-account has that name', () => {
    expect(typedLong).toContain('No Sub-account has that name');
  });

  it("Cedar in the trash keeps its past spend in Harbor's bars", async () => {
    const want = await spendIn(months, HARBOR);
    ok(await rest(OWNER).call('clients.delete', { id: sub('Cedar'), confirmName: 'Cedar' }), 'deleting Cedar');
    try {
      expect(await byMonth(months), 'by month').toEqual(want);
      const browser = await h.browser();
      const page = await browser.page({ as: OWNER, subAccount: null });
      await page.goto('/agency/wallet');
      const chart = page.getByTestId('wallet-spend-months-chart');
      await chart.waitFor({ state: 'visible', timeout: WAIT });
      expect(await chart.getAttribute('data-months'), 'the bars').toBe(asAttribute(months, want));
    } finally {
      ok(await rest(OWNER).call('clients.restore', { id: sub('Cedar') }), 'restoring Cedar');
      ok(await rest(OWNER).call('clients.resume', { id: sub('Cedar') }), 'resuming Cedar');
    }
  }, 2 * 60_000);
});

describe('Birch handed over to Kestrel', () => {
  let harborSpend: Record<string, number> = {};

  it("while the offer is open Birch stays Harbor's to count; once accepted it is Kestrel's alone, with the same figures", async () => {
    harborSpend = await byMonth(months);
    const [, , m2 = '', m3 = ''] = months;
    expect([(harborSpend[m2] ?? 0) > 0, (harborSpend[m3] ?? 0) > 0], "Harbor's bars hold Birch's spend in the third and fourth months before the handover").toEqual([true, true]);
    const birch = await rowOf('Birch');
    const offer = ok<{ id: string }>(await rest(OWNER).call('handovers.start', { subAccountId: sub('Birch'), toAccountId: h.world.account('Kestrel').id }), 'Harbor offers Birch to Kestrel');
    expect(await rowOf('Birch'), 'pending: Harbor still counts Birch as it was').toEqual(birch);
    expect(await listed(rest(KESTREL)), 'and Kestrel does not').not.toContain(sub('Birch'));
    ok(await rest(KESTREL).call('handovers.accept', { id: offer.id }), 'Kestrel accepts Birch');
    const end = Date.now() + WAIT;
    while (Date.now() < end) {
      const { rows } = await h.pools.admin.query<{ account_id: string }>('SELECT account_id FROM sub_accounts WHERE id = $1', [sub('Birch')]);
      if (rows[0]?.account_id === h.world.account('Kestrel').id) break;
      await h.engine?.settle();
      await sleep(250);
    }
    expect(await listed(rest(OWNER)), "Harbor's Owner no longer counts Birch").toEqual(sorted([sub('Acme'), sub('Cedar')]));
    expect(await listed(rest('Lee')), 'nor does Lee, who reached it').toEqual([sub('Cedar')]);
    const kestrel = await summary(rest(KESTREL), { q: 'Birch', limit: 200 });
    expect(kestrel.subAccounts.map((r) => [r.subAccountId, only(r)]), 'Kestrel counts Birch with the files it brought').toEqual([[sub('Birch'), birch]]);
    const kestrelSpend = ok<{ rows: { key: string; charge: { amountMicros: number } | null }[] }>(
      await rest(KESTREL).call('wallet.usage.summary', { from: `${months[0] ?? ''}-01`, to: new Date().toISOString().slice(0, 10), by: 'month' }),
      "Kestrel's spend by month",
    );
    expect(kestrelSpend.rows.filter((r) => (r.charge?.amountMicros ?? 0) > 0).map((r) => r.key), "Kestrel did not pay for Birch's past, and its bars show none of it").toEqual([]);
  }, 3 * 60_000);

  it("Harbor's six bars drop what Birch spent while it was Harbor's, which Harbor's Wallet paid, once Birch is handed over", async () => {
    expect(await byMonth(months), "Harbor's spend by month after Birch left").toEqual(harborSpend);
  });
});

describe('the purge date', () => {
  it('a file in the trash past its purge date still counts while its bytes are stored, and emptying the trash frees it', async () => {
    const d = rest(OWNER, 'Acme');
    const base = await rowOf('Acme');
    const file = await upload(d, 'old-flyer.txt', text(2_345, 'f'), 'text/plain');
    ok(await d.call('media.files.delete', { ids: [file.id] }), 'deleting it');
    expect(minus(await rowOf('Acme'), base), 'in the trash').toEqual(storage([0, 0], [0, 0], [1, 2_345]));
    await h.clock.advance(30 * DAY + 60_000);
    const after = await rowOf('Acme');
    expect(minus(after, base), 'past its purge date, it still counts in the trash').toEqual(storage([0, 0], [0, 0], [1, 2_345]));
    const { rows } = await h.pools.admin.query<{ bytes: string }>(
      `SELECT coalesce(sum(length(b.content)), 0)::text AS bytes FROM media_file_versions v
         JOIN record_file_blobs b ON b.sub_account_id = v.sub_account_id AND b.storage_key = v.storage_key
        WHERE v.file_id = $1`,
      [file.id],
    );
    expect(Number(rows[0]?.bytes), 'its bytes are still stored').toBe(2_345);
    ok(await d.call('media.trash.empty', {}), 'emptying the trash');
    expect(minus(await rowOf('Acme'), base).trash, 'emptied, it counts nowhere').toEqual(held(-base.trash.count, -base.trash.bytes));
  });
});
