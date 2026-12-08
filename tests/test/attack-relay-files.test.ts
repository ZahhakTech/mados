// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { Worker } from 'node:worker_threads';
import { relaySendProvider, sendSeam, servedSendProvider, type SendProvider, type SendRequest, type SendResult } from '@mados/engine';
import { FILES_SEAM, FILE_COUNTS, FILE_LIMITS, RelayRefusal, createFileStore, createRelay, relayConnector, sendBackup, serve, stageFile, stageReleasable, type FileLevel, type RelayCall, type RelayFilesPort, type RelayOptions } from '@mados/relay';
import { ROLE_ACTIONS, inputJsonSchema, type RoleAction } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { ModelAnswer } from '../src/fakes-ai.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { ACME_MAIN, later, poll, readyToText } from './attack-bulk-send.ts';
import { established } from './attack-phone.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const RELAY = 'https://relay.test';
const T0 = Date.parse('2026-11-11T12:00:00Z');

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const envelope = (bytes = 300): Buffer => Buffer.concat([Buffer.from('MADOS-BACKUP-ENVELOPE-1\0'), randomBytes(bytes)]);
const ageFile = (bytes = 300): Buffer => Buffer.concat([Buffer.from(`age-encryption.org/v1\n-> X25519 ${randomBytes(32).toString('base64')}\n${randomBytes(32).toString('base64')}\n--- ${randomBytes(32).toString('base64')}\n`), randomBytes(bytes)]);

async function thrown(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  throw new Error('the call answered, and was expected to be refused');
}

type Level = FileLevel;

interface Install {
  id: string;
  key: { id: string; secret: string };
}
const INSTALL_A: Install = { id: 'install_a', key: { id: 'rk_a', secret: 'secret-of-install-a' } };
const INSTALL_B: Install = { id: 'install_b', key: { id: 'rk_b', secret: 'secret-of-install-b' } };

interface Wire {
  seam: string;
  method: string;
  sent: string;
  status: number | null;
  answer: unknown;
}

function relayOf(options: { levels?: Partial<Record<string, Level>>; balances?: Partial<Record<string, number>>; seams?: (now: () => number) => RelayOptions['seams']; guard?: NonNullable<RelayOptions['guard']> } = {}) {
  const clock = { now: T0 };
  const now = (): number => clock.now;
  const files = createFileStore({ url: () => RELAY, now, level: (installId) => options.levels?.[installId] ?? 'instant', balance: (installId) => options.balances?.[installId] ?? 25_000_000 });
  const relay = createRelay({
    installs: (keyId) => {
      const found = [INSTALL_A, INSTALL_B].find((install) => install.key.id === keyId);
      return Promise.resolve(found ? { id: found.id, secrets: [found.key.secret] } : null);
    },
    seams: options.seams?.(now) ?? [],
    now,
    files,
    ...(options.guard ? { guard: options.guard } : {}),
  });
  const state = { down: false, dropUploads: false, garble: 0, lose: 0 };
  const wire: Wire[] = [];
  const fetch = async (request: Request): Promise<Response> => {
    const sent = request.method === 'POST' ? await request.clone().text() : '';
    let call: Partial<RelayCall> = {};
    try {
      call = sent === '' ? {} : (JSON.parse(sent) as Partial<RelayCall>);
    } catch {
    }
    const entry: Wire = { seam: call.seam ?? '', method: call.method ?? request.method, sent, status: null, answer: null };
    wire.push(entry);
    if (state.down || (state.dropUploads && request.method === 'PUT')) throw new TypeError('fetch failed: the relay did not answer');
    if (request.method === 'POST' && state.garble > 0) {
      state.garble--;
      entry.status = 502;
      return new Response('<html><body>502 Bad Gateway</body></html>', { status: 502, headers: { 'content-type': 'text/html' } });
    }
    const response = await relay.fetch(request);
    if (request.method === 'POST' && state.lose > 0 && response.status === 200) {
      state.lose--;
      throw new TypeError('fetch failed: the connection closed before the relay answered');
    }
    entry.status = response.status;
    if (request.method === 'POST') entry.answer = await response.clone().json().catch(() => null);
    return response;
  };
  const connector = (install: Install) => relayConnector({ url: RELAY, key: install.key, now, fetch });
  const port = (install: Install): RelayFilesPort => connector(install).seam(FILES_SEAM);
  const get = (url: string): Promise<Response> => relay.fetch(new Request(url));
  const put = (url: string, bytes?: Uint8Array): Promise<Response> => relay.fetch(new Request(url, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, ...(bytes === undefined ? {} : { body: Buffer.from(bytes) }) }));
  const keep = (install: Install, content: Uint8Array, scheme: 'age-v1' | 'other' = 'other', name = `backup-${randomBytes(3).toString('hex')}.bin`): Promise<string> => sendBackup(port(install), fetch, { name, content, encryption: { scheme } });
  const stage = (install: Install, file: { name: string; contentType: string; content: Uint8Array; subAccountId?: string; seconds?: number }): Promise<string> => stageFile(port(install), fetch, file);
  return { clock, files, relay, fetch, state, wire, connector, port, get, put, keep, stage };
}

async function limitsSaid(w: ReturnType<typeof relayOf>, install: Install): Promise<{ stagedFileBytes: number; stagedSeconds: number; backupBytes: number }> {
  const numberIn = (message: string, pattern: RegExp): number => {
    const found = pattern.exec(message)?.[1];
    if (found === undefined) throw new Error(`the relay named no limit: "${message}"`);
    return Number(found);
  };
  const file = await thrown(w.port(install).stage({ name: 'far.mp4', contentType: 'video/mp4', bytes: 2 ** 50 }));
  const backup = await thrown(w.port(install).backupStart({ name: 'far.age', bytes: 2 ** 50, sha256: sha(Buffer.from('x')), encryption: { scheme: 'age-v1' } }));
  const yearLong = await w.port(install).stage({ name: 'year.png', contentType: 'image/png', bytes: 1, seconds: 365 * 86_400 });
  return { stagedFileBytes: numberIn(file.message, /\((\d+)\)/), stagedSeconds: (Date.parse(yearLong.expiresAt) - w.clock.now) / 1_000, backupBytes: numberIn(backup.message, /pass the (\d+)/) };
}

const bytesOf = async (response: Response): Promise<Buffer> => Buffer.from(await response.arrayBuffer());
const reasonOf = async (response: Response): Promise<string> => ((await response.json().catch(() => null)) as { reason?: unknown } | null)?.reason?.toString() ?? '';
const idOf = (url: string): string => new URL(url).pathname.split('/').at(-1) ?? '';

describe("a relay's backups, asked by two installs", () => {
  it("another install never lists, fetches or deletes an install's backup: not by its id, not by a guess at its address, and not by a fetch address after its 15 minutes or after the backup is deleted", async () => {
    const w = relayOf();
    const mine = envelope();
    const theirs = envelope();
    const a = await w.keep(INSTALL_A, mine, 'other', 'a.bin');
    const b = await w.keep(INSTALL_B, theirs, 'other', 'b.bin');
    expect((await w.port(INSTALL_A).backups()).map((backup) => [backup.id, backup.name, backup.bytes, backup.sha256])).toEqual([[a, 'a.bin', mine.length, sha(mine)]]);
    expect((await w.port(INSTALL_B).backups()).map((backup) => backup.id)).toEqual([b]);

    const refused = await thrown(w.port(INSTALL_B).backupFetch({ id: a }));
    expect(refused.message).toBe((await thrown(w.port(INSTALL_B).backupFetch({ id: 'b_nobodyhasthisone' }))).message);
    expect(await w.port(INSTALL_B).backupDelete({ id: a })).toEqual({ deleted: true });
    expect((await w.port(INSTALL_A).backups()).map((backup) => backup.id), "A's backup after B asked to delete it").toEqual([a]);
    expect((await w.port(INSTALL_B).backups()).map((backup) => backup.id)).toEqual([b]);

    for (const guess of [`${RELAY}/files/backup/${a}`, `${RELAY}/files/${a}`, `${RELAY}/files/backup/`, `${RELAY}/files/upload/${a}`]) expect((await w.get(guess)).status, guess).toBe(404);

    const address = await w.port(INSTALL_A).backupFetch({ id: a });
    expect(address).toMatchObject({ bytes: mine.length, sha256: sha(mine), expiresAt: new Date(T0 + 15 * MINUTE).toISOString() });
    expect(address.url.startsWith(`${RELAY}/files/backup/`)).toBe(true);
    expect((await bytesOf(await w.get(address.url))).equals(mine)).toBe(true);
    w.clock.now = T0 + 15 * MINUTE - 1_000;
    expect((await w.get(address.url)).status).toBe(200);
    w.clock.now = T0 + 15 * MINUTE + 1_000;
    const late = await w.get(address.url);
    expect([late.status, (await bytesOf(late)).includes(mine.subarray(0, 40))]).toEqual([404, false]);

    const again = await w.port(INSTALL_A).backupFetch({ id: a });
    expect(await w.port(INSTALL_A).backupDelete({ id: a })).toEqual({ deleted: true });
    expect((await w.get(again.url)).status).toBe(404);
    expect(await w.port(INSTALL_A).backups()).toEqual([]);
    expect([...w.files.kept.keys()]).toEqual([b]);
  });

  it('exactly the declared bytes are kept: fewer answer 400, more 413, another SHA-256 400 and a PUT with no body 400, each keeping nothing; the declared bytes answer 200 with their id, size and SHA-256', async () => {
    const w = relayOf();
    const content = envelope(500);
    const declare = () => w.port(INSTALL_A).backupStart({ name: 'declared.bin', bytes: content.length, sha256: sha(content), encryption: { scheme: 'other' } });
    const other = Buffer.from(content);
    other[content.length - 1] = (other[content.length - 1] ?? 0) ^ 0xff;
    const wrong: [string, Uint8Array | undefined, number][] = [
      ['fewer bytes than declared', content.subarray(0, content.length - 1), 400],
      ['more bytes than declared', Buffer.concat([content, Buffer.from([0])]), 413],
      ['another SHA-256 than declared', other, 400],
      ['no body', undefined, 400],
    ];
    for (const [what, bytes, status] of wrong) {
      const answered = await w.put((await declare()).uploadUrl, bytes);
      expect([what, answered.status, (await reasonOf(answered)) !== ''], what).toEqual([what, status, true]);
      expect(w.files.kept.size, `${what}: backups kept`).toBe(0);
    }
    const picture = randomBytes(200);
    const declareFile = () => w.port(INSTALL_A).stage({ name: 'a.png', contentType: 'image/png', bytes: picture.length, sha256: sha(picture) });
    const otherPicture = Buffer.from(picture);
    otherPicture[0] = (otherPicture[0] ?? 0) ^ 0xff;
    for (const [what, bytes, status] of [['fewer', picture.subarray(1), 400], ['more', Buffer.concat([picture, picture]), 413], ['another SHA-256', otherPicture, 400], ['no body', undefined, 400]] as const) {
      const staged = await declareFile();
      expect([what, (await w.put(staged.uploadUrl, bytes)).status], `a staged file: ${what}`).toEqual([what, status]);
      expect([w.files.staged.size, (await w.get(staged.url)).status], `a staged file: ${what}`).toEqual([0, 404]);
    }
    const started = await declare();
    const answered = await w.put(started.uploadUrl, content);
    expect([answered.status, await answered.json()]).toEqual([200, { id: started.id, bytes: content.length, sha256: sha(content) }]);
    expect([...w.files.kept.keys()]).toEqual([started.id]);
    const address = await w.port(INSTALL_A).backupFetch({ id: started.id });
    expect((await bytesOf(await w.get(address.url))).equals(content)).toBe(true);
  });

  it("an upload address works once, whatever the answer: after a refused upload and after a kept one it answers 404, as an address the relay never gave and one more than 15 minutes old do, and another file's bytes are refused at it", async () => {
    const w = relayOf();
    const content = envelope();
    const declare = (of: Uint8Array = content) => w.port(INSTALL_A).backupStart({ name: 'once.bin', bytes: of.length, sha256: sha(of), encryption: { scheme: 'other' } });

    const first = await declare();
    expect((await w.put(first.uploadUrl, content.subarray(0, 10))).status).toBe(400);
    expect((await w.put(first.uploadUrl, content)).status, 'the declared bytes, after a refused upload to the same address').toBe(404);
    expect(w.files.kept.size).toBe(0);

    const second = await declare();
    expect((await w.put(second.uploadUrl, content)).status).toBe(200);
    const replacement = envelope(content.length - 24);
    expect(replacement.length).toBe(content.length);
    expect((await w.put(second.uploadUrl, replacement)).status, 'other bytes to a used address').toBe(404);
    expect((await w.put(second.uploadUrl, content)).status, 'the same bytes to a used address').toBe(404);
    expect([...w.files.kept.values()].map((kept) => [kept.backup.id, Buffer.from(kept.content).equals(content)])).toEqual([[second.id, true]]);

    expect((await w.put(`${RELAY}/files/upload/${randomBytes(18).toString('base64url')}`, content)).status).toBe(404);
    expect((await w.put(`${RELAY}/files/upload/${second.id}`, content)).status).toBe(404);

    const bigger = envelope(900);
    const forBigger = await declare(bigger);
    expect((await w.put(forBigger.uploadUrl, content)).status, "one file's bytes at another's address").toBe(400);
    expect((await w.put(forBigger.uploadUrl, bigger)).status).toBe(404);

    const inTime = await declare();
    const late = await declare();
    w.clock.now = T0 + 15 * MINUTE - 1_000;
    expect((await w.put(inTime.uploadUrl, content)).status, 'a second before the 15 minutes are up').toBe(200);
    w.clock.now = T0 + 15 * MINUTE + 1_000;
    expect((await w.put(late.uploadUrl, content)).status, 'a second after the 15 minutes').toBe(404);
    expect([...w.files.kept.keys()].sort()).toEqual([second.id, inTime.id].sort());
  });

  it('a backup that is not encrypted is refused with 400 and nothing is kept: one that begins as gzip, zip or a database dump does; `age-v1` is known by its first line, `other` is taken as an envelope, and what is fetched is what was sent, to the byte', async () => {
    const w = relayOf();
    const plain: [string, Buffer][] = [
      ['gzip', Buffer.concat([Buffer.from([0x1f, 0x8b, 0x08, 0x00]), randomBytes(200)])],
      ['zip', Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), randomBytes(200)])],
      ["a database dump in Postgres's own format", Buffer.concat([Buffer.from('PGDMP\x01\x0e\x00', 'latin1'), randomBytes(200)])],
      ['a database dump as SQL', Buffer.from(`--\n-- PostgreSQL database dump\n--\n\nSET statement_timeout = 0;\nCREATE TABLE accounts (id uuid);\n${'-- '.repeat(60)}`)],
      ['a database dump as SQL with Windows line ends', Buffer.from(`--\r\n-- PostgreSQL database dump\r\n--\r\n\r\nSET statement_timeout = 0;\r\n${'-- '.repeat(60)}`)],
      ['an SQLite database', Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), randomBytes(200)])],
    ];
    for (const [what, content] of plain) {
      const started = await w.port(INSTALL_A).backupStart({ name: `${what}.bin`, bytes: content.length, sha256: sha(content), encryption: { scheme: 'other' } });
      const answered = await w.put(started.uploadUrl, content);
      expect([what, answered.status], what).toEqual([what, 400]);
      expect(await reasonOf(answered)).toMatch(/encrypted/);
      expect([w.files.kept.size, (await w.put(started.uploadUrl, content)).status], what).toEqual([0, 404]);
    }
    const notAge = envelope();
    const claimed = await w.port(INSTALL_A).backupStart({ name: 'claims-age.bin', bytes: notAge.length, sha256: sha(notAge), encryption: { scheme: 'age-v1' } });
    expect((await w.put(claimed.uploadUrl, notAge)).status, 'declared age-v1, not in the age format').toBe(400);
    expect(w.files.kept.size).toBe(0);

    const age = ageFile(4_000);
    const own = envelope(4_000);
    const kept = [await w.keep(INSTALL_A, age, 'age-v1', 'in-age.age'), await w.keep(INSTALL_A, own, 'other', 'own-envelope.bin')];
    expect((await w.port(INSTALL_A).backups()).map((backup) => [backup.id, backup.name, backup.bytes, backup.sha256, backup.encryption.scheme, backup.createdAt])).toEqual([
      [kept[0], 'in-age.age', age.length, sha(age), 'age-v1', new Date(T0).toISOString()],
      [kept[1], 'own-envelope.bin', own.length, sha(own), 'other', new Date(T0).toISOString()],
    ]);
    for (const [id, content] of [[kept[0], age], [kept[1], own]] as const) {
      const address = await w.port(INSTALL_A).backupFetch({ id: id ?? '' });
      const fetched = await w.get(address.url);
      expect([fetched.status, fetched.headers.get('content-type'), (await bytesOf(fetched)).equals(content)]).toEqual([200, 'application/octet-stream', true]);
    }
  });

  it("regression: a database dump of the whole server (pg_dumpall's SQL) sent as `other` was kept, where a database dump is refused: it answers 400 and nothing is kept", async () => {
    const w = relayOf();
    const dump = Buffer.from(`--\n-- PostgreSQL database cluster dump\n--\n\nSET default_transaction_read_only = off;\nCREATE ROLE mados_app;\n${'-- '.repeat(60)}`);
    const started = await w.port(INSTALL_A).backupStart({ name: 'all.sql', bytes: dump.length, sha256: sha(dump), encryption: { scheme: 'other' } });
    expect([(await w.put(started.uploadUrl, dump)).status, w.files.kept.size]).toEqual([400, 0]);
  });

  it('the relay never removes a backup to make room: every backup an install sent is still listed and fetched, oldest first, and only its own delete removes one', async () => {
    const w = relayOf();
    const sent: { id: string; content: Buffer }[] = [];
    for (let n = 0; n < 12; n++) {
      w.clock.now = T0 + n * MINUTE;
      const content = envelope(64 + n);
      sent.push({ id: await w.keep(INSTALL_A, content, 'other', `night-${n}.bin`), content });
    }
    expect((await w.port(INSTALL_A).backups()).map((backup) => backup.id)).toEqual(sent.map((backup) => backup.id));
    const oldest = sent[0];
    if (!oldest) throw new Error('no backup was sent');
    expect((await bytesOf(await w.get((await w.port(INSTALL_A).backupFetch({ id: oldest.id })).url))).equals(oldest.content)).toBe(true);
    await w.port(INSTALL_A).backupDelete({ id: oldest.id });
    expect((await w.port(INSTALL_A).backups()).map((backup) => backup.id)).toEqual(sent.slice(1).map((backup) => backup.id));
  });

  it('regression: the relay kept any number of backups for an install: the one past its level\'s count is refused with 403 coded limit, saying to delete one or ask for more, and once one is deleted the next is kept', async () => {
    const w = relayOf();
    const most = FILE_COUNTS.instant.backups;
    let refused: { at: number; status: number; code: string | undefined; message: string } | null = null;
    const ids: string[] = [];
    for (let n = 0; n <= most && refused === null; n++) {
      await w.keep(INSTALL_A, envelope(8), 'other', `n-${n}.bin`).then(
        (id) => ids.push(id),
        (error: unknown) => (refused = error instanceof RelayRefusal ? { at: n, status: error.status, code: error.code, message: error.message } : { at: n, status: 0, code: undefined, message: String(error) }),
      );
    }
    const first = ids[0];
    if (first === undefined) throw new Error('no backup was kept');
    await w.port(INSTALL_A).backupDelete({ id: first });
    const again = await w.keep(INSTALL_A, envelope(8), 'other', 'after-delete.bin').then(() => 'kept', (error: unknown) => String(error));
    const r = refused as { at: number; status: number; code: string | undefined; message: string } | null;
    expect({ at: r?.at, status: r?.status, code: r?.code, delete: /delete a backup/.test(r?.message ?? ''), more: (r?.message ?? '').includes(`${RELAY}/account`), again }).toEqual({ at: most, status: 403, code: 'limit', delete: true, more: true, again: 'kept' });
  });

  it('backups and staged files declared and never sent hold their place: with the count declared and nothing sent, one more of each is refused with 403 coded limit', async () => {
    const w = relayOf();
    const port = w.port(INSTALL_A);
    const declare = {
      backup: (n: number) => port.backupStart({ name: `d-${n}.age`, bytes: 8, sha256: sha(Buffer.from(String(n))), encryption: { scheme: 'age-v1' } }),
      staged: (n: number) => port.stage({ name: `d-${n}.png`, contentType: 'image/png', bytes: 1 }),
    };
    const counts = { backup: FILE_COUNTS.instant.backups, staged: FILE_COUNTS.instant.stagedFiles };
    const outcome: Record<string, string> = {};
    for (const kind of ['backup', 'staged'] as const) {
      for (let n = 0; n < counts[kind]; n++) await declare[kind](n);
      const refused = await thrown(declare[kind](counts[kind]));
      outcome[kind] = refused instanceof RelayRefusal ? `${refused.status} ${refused.code ?? ''}` : `not a refusal: ${refused.message}`;
    }
    expect(outcome).toEqual({ backup: '403 limit', staged: '403 limit' });
  });

  it('regression: the relay took a backup of any size, an Instant install declaring one of a terabyte being answered an address to send it to: it is refused', async () => {
    const w = relayOf();
    const refused = await thrown(w.port(INSTALL_A).backupStart({ name: 'huge.age', bytes: 1_000_000_000_000, sha256: sha(Buffer.from('x')), encryption: { scheme: 'age-v1' } }));
    expect(refused.message).not.toBe('');
  });

  it("all of an install's backups together are bounded by its level: at Instant one past 50 GB in all is refused with 403 and how to ask for more, at Approved it is taken up to 1 TB and refused past that; what it already keeps counts, and a delete makes room", async () => {
    const answers = async (w: ReturnType<typeof relayOf>, install: Install, bytes: number): Promise<string> => {
      const from = w.wire.length;
      try {
        const started = await w.port(install).backupStart({ name: `${bytes}.age`, bytes, sha256: sha(Buffer.from(String(bytes))), encryption: { scheme: 'age-v1' } });
        return started.uploadUrl.startsWith(`${RELAY}/files/upload/`) ? 'an address' : `no address: ${JSON.stringify(started)}`;
      } catch (error) {
        const said = error instanceof Error ? error.message : String(error);
        return `${w.wire.slice(from).at(-1)?.status ?? 'none'}${/\/account/.test(said) ? ', saying how to ask for more' : `: ${said}`}`;
      }
    };
    const REFUSED = '403, saying how to ask for more';
    const fresh = () => relayOf({ levels: { [INSTALL_B.id]: 'approved' } });
    const instant = (await limitsSaid(fresh(), INSTALL_A)).backupBytes;
    const approved = (await limitsSaid(fresh(), INSTALL_B)).backupBytes;
    expect({
      'Instant, at its limit': await answers(fresh(), INSTALL_A, instant),
      'Instant, a byte past it': await answers(fresh(), INSTALL_A, instant + 1),
      'Approved, a byte past Instant': await answers(fresh(), INSTALL_B, instant + 1),
      'Approved, at its limit': await answers(fresh(), INSTALL_B, approved),
      'Approved, a byte past it': await answers(fresh(), INSTALL_B, approved + 1),
    }).toEqual({ 'Instant, at its limit': 'an address', 'Instant, a byte past it': REFUSED, 'Approved, a byte past Instant': 'an address', 'Approved, at its limit': 'an address', 'Approved, a byte past it': REFUSED });
    const w = fresh();
    const kept = ageFile(4_000);
    const id = await w.keep(INSTALL_A, kept, 'age-v1');
    expect(await answers(w, INSTALL_A, instant - kept.length + 1)).toBe(REFUSED);
    await w.port(INSTALL_A).backupDelete({ id });
    expect([await answers(w, INSTALL_A, instant - kept.length + 1), w.files.kept.size]).toEqual(['an address', 0]);
  });

  it('regression: an Instant install declaring two backups of 30 GB one after the other was answered an address for each, 60 GB where 50 GB in all is its limit: the second is refused with 403 and how to ask for more', async () => {
    const w = relayOf();
    const declare = () => w.port(INSTALL_A).backupStart({ name: 'thirty.age', bytes: Math.floor(FILE_LIMITS.instant.backupBytes * 0.6), sha256: sha(Buffer.from('30')), encryption: { scheme: 'age-v1' } });
    await declare();
    const refused = await thrown(declare());
    expect([refused instanceof RelayRefusal ? refused.status : refused.message, /\/account/.test(refused.message)]).toEqual([403, true]);
  });

  it("a backup's declared bytes count against the limit while its address works and no longer once it has ended unused: a second backup refused a second before the 15 minutes are up is answered an address a second after", async () => {
    const w = relayOf();
    const declare = () => w.port(INSTALL_A).backupStart({ name: 'thirty.age', bytes: Math.floor(FILE_LIMITS.instant.backupBytes * 0.6), sha256: sha(Buffer.from('30')), encryption: { scheme: 'age-v1' } });
    await declare();
    w.clock.now = T0 + 15 * MINUTE - 1_000;
    const refused = await thrown(declare());
    expect(refused instanceof RelayRefusal ? refused.status : refused.message).toBe(403);
    w.clock.now = T0 + 15 * MINUTE + 1_000;
    expect((await declare()).uploadUrl.startsWith(`${RELAY}/files/upload/`)).toBe(true);
  });
});

describe("a relay's staged files", () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(300)]);
  const HTML = Buffer.from('<!doctype html><html><body><script>document.title = document.domain</script></body></html>');
  const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>fetch("/account")</script></svg>');

  it("a staged file's address needs no key and gives exactly the file, as its declared type only when that is an image, a video, audio, a PDF, a vCard or plain text; an HTML page, a script and anything else come as plain bytes that no browser reads as a page", async () => {
    const w = relayOf();
    const served: [string, Buffer, string][] = [
      ['image/png', PNG, 'image/png'],
      ['image/jpeg', randomBytes(100), 'image/jpeg'],
      ['video/mp4', randomBytes(100), 'video/mp4'],
      ['audio/mpeg', randomBytes(100), 'audio/mpeg'],
      ['application/pdf', Buffer.from('%PDF-1.7\n'), 'application/pdf'],
      ['text/vcard', Buffer.from('BEGIN:VCARD\nVERSION:3.0\nFN:Ada\nEND:VCARD\n'), 'text/vcard'],
      ['text/plain', Buffer.from('Hello, Ada.'), 'text/plain'],
      ['text/html', HTML, 'application/octet-stream'],
      ['text/html; charset=utf-8', HTML, 'application/octet-stream'],
      ['application/xhtml+xml', HTML, 'application/octet-stream'],
      ['text/javascript', Buffer.from('alert(1)'), 'application/octet-stream'],
      ['application/javascript', Buffer.from('alert(1)'), 'application/octet-stream'],
      ['text/xml', SVG, 'application/octet-stream'],
      ['application/json', Buffer.from('{}'), 'application/octet-stream'],
      ['text/css', Buffer.from('body{}'), 'application/octet-stream'],
      ['image/png\r\ncontent-type: text/html', HTML, 'application/octet-stream'],
      ['not a type', Buffer.from('?'), 'application/octet-stream'],
    ];
    for (const [declared, content, expected] of served) {
      const url = await w.stage(INSTALL_A, { name: 'file', contentType: declared, content, subAccountId: 'sub_acme' });
      expect(url.startsWith(`${RELAY}/files/f_`), url).toBe(true);
      const answered = await w.get(url);
      expect([declared, answered.status, answered.headers.get('content-type'), answered.headers.get('x-content-type-options')], declared).toEqual([declared, 200, expected, 'nosniff']);
      expect((await bytesOf(answered)).equals(content), `${declared}: the bytes`).toBe(true);
    }
    expect(new Set([...w.files.staged.values()].map((file) => `${file.installId} ${file.subAccountId ?? ''}`))).toEqual(new Set(['install_a sub_acme']));
  });

  it("regression: an SVG file staged as image/svg+xml was served as SVG from the relay's own address, where its script ran as the relay's page: it comes as plain bytes, as an HTML page does", async () => {
    const w = relayOf();
    const answered = await w.get(await w.stage(INSTALL_A, { name: 'logo.svg', contentType: 'image/svg+xml', content: SVG }));
    expect([answered.status, answered.headers.get('content-type')]).toEqual([200, 'application/octet-stream']);
  });

  it('every staged file is answered with nosniff and a sandbox policy, a picture keeping its own type, and an SVG, an HTML page and XML each come as a download: application/octet-stream with an attachment disposition', async () => {
    const w = relayOf();
    const XML = Buffer.from('<?xml version="1.0"?><x:script xmlns:x="http://www.w3.org/1999/xhtml">fetch("/account")</x:script>');
    const files: [string, Buffer][] = [
      ['image/png', PNG],
      ['image/svg+xml', SVG],
      ['IMAGE/SVG+XML', SVG],
      ['image/svg+xml; charset=utf-8', SVG],
      ['text/html', HTML],
      ['text/html; charset=utf-8', HTML],
      ['application/xhtml+xml', HTML],
      ['text/xml', XML],
      ['application/xml', XML],
    ];
    const DOWNLOAD = { type: 'application/octet-stream', attachment: true };
    const seen: Record<string, unknown> = {};
    for (const [declared, content] of files) {
      const answered = await w.get(await w.stage(INSTALL_A, { name: 'file', contentType: declared, content }));
      seen[declared] = {
        status: answered.status,
        type: answered.headers.get('content-type'),
        attachment: /^attachment\s*(;|$)/i.test(answered.headers.get('content-disposition') ?? ''),
        nosniff: answered.headers.get('x-content-type-options'),
        policy: answered.headers.get('content-security-policy'),
        bytes: (await bytesOf(answered)).equals(content),
      };
    }
    const asIt = { status: 200, nosniff: 'nosniff', policy: 'sandbox', bytes: true };
    expect(seen).toEqual({
      'image/png': { ...asIt, type: 'image/png', attachment: false },
      ...Object.fromEntries(files.filter(([declared]) => declared !== 'image/png').map(([declared]) => [declared, { ...asIt, ...DOWNLOAD }])),
    });
  });

  it("a staged file's address works for an hour unless the install says, 7 days at most, and stops at its end: it then answers 404 and the relay holds its bytes no more", async () => {
    const w = relayOf();
    const WEEK = FILE_LIMITS.instant.stagedSeconds * 1_000;
    const declare = async (seconds?: number) => {
      const staged = await w.port(INSTALL_A).stage({ name: 'a.png', contentType: 'image/png', bytes: PNG.length, sha256: sha(PNG), ...(seconds === undefined ? {} : { seconds }) });
      expect((await w.put(staged.uploadUrl, PNG)).status).toBe(200);
      return staged;
    };
    const anHour = await declare();
    const twoMinutes = await declare(120);
    const tooLong = await declare(30 * 24 * 3_600);
    expect([anHour.expiresAt, twoMinutes.expiresAt, tooLong.expiresAt]).toEqual([new Date(T0 + HOUR).toISOString(), new Date(T0 + 2 * MINUTE).toISOString(), new Date(T0 + WEEK).toISOString()]);
    const answers = async () => [(await w.get(anHour.url)).status, (await w.get(twoMinutes.url)).status, (await w.get(tooLong.url)).status];
    w.clock.now = T0 + 2 * MINUTE - 1_000;
    expect(await answers()).toEqual([200, 200, 200]);
    w.clock.now = T0 + 2 * MINUTE + 1_000;
    expect(await answers()).toEqual([200, 404, 200]);
    w.clock.now = T0 + HOUR - 1_000;
    expect(await answers()).toEqual([200, 404, 200]);
    w.clock.now = T0 + HOUR + 1_000;
    expect(await answers()).toEqual([404, 404, 200]);
    w.clock.now = T0 + 24 * HOUR + 1_000;
    expect(await answers()).toEqual([404, 404, 200]);
    w.clock.now = T0 + WEEK - 1_000;
    expect(await answers()).toEqual([404, 404, 200]);
    w.clock.now = T0 + WEEK + 1_000;
    const ended = await w.get(tooLong.url);
    expect([ended.status, (await bytesOf(ended)).includes(PNG.subarray(0, 16))]).toEqual([404, false]);
    expect(w.files.staged.size, 'files the relay still holds, each asked for after its end').toBe(0);
  });

  it('regression: a staged file nobody fetched after its end stayed in the relay for good, its bytes removed only by a request for its address: the next file staged finds it gone', async () => {
    const w = relayOf();
    await w.stage(INSTALL_A, { name: 'a.png', contentType: 'image/png', content: PNG });
    w.clock.now = T0 + FILE_LIMITS.instant.stagedSeconds * 1_000 + HOUR;
    await w.stage(INSTALL_A, { name: 'b.png', contentType: 'image/png', content: PNG });
    expect([...w.files.staged.values()].map((file) => file.name)).toEqual(['b.png']);
  });

  it("a staged file's address reads that file and no other: not a backup by its id, not through a path that climbs, not another install's file by a changed id, and an upload address gives nothing back", async () => {
    const w = relayOf();
    const backup = envelope();
    const theirs = await w.keep(INSTALL_B, backup, 'other', 'theirs.bin');
    const theirFile = await w.stage(INSTALL_B, { name: 'theirs.png', contentType: 'image/png', content: randomBytes(64), subAccountId: 'sub_b' });
    const mine = await w.stage(INSTALL_A, { name: 'mine.png', contentType: 'image/png', content: PNG, subAccountId: 'sub_a' });
    const declared = await w.port(INSTALL_B).backupStart({ name: 'waiting.bin', bytes: backup.length, sha256: sha(backup), encryption: { scheme: 'other' } });
    const id = idOf(mine);
    expect([id, idOf(theirFile)].every((made) => /^f_[A-Za-z0-9_-]{24}$/.test(made)) && id !== idOf(theirFile)).toBe(true);
    const nothing: string[] = [
      `${RELAY}/files/${theirs}`,
      `${RELAY}/files/${id}/../${theirs}`,
      `${RELAY}/files/%2e%2e/files/backup/${theirs}`,
      `${RELAY}/files/backup/${theirs}`,
      `${RELAY}/files/backup/${id}`,
      `${RELAY}/files/backup/../${theirs}`,
      `${RELAY}/files/${id.slice(0, -1)}${id.endsWith('A') ? 'B' : 'A'}`,
      `${RELAY}/files/${id.toLowerCase() === id ? id.toUpperCase() : id.toLowerCase()}`,
      `${RELAY}/files/`,
      `${RELAY}/files/upload/${idOf(declared.uploadUrl)}`,
      declared.uploadUrl,
    ];
    const gives = async (address: string): Promise<string> => {
      const answered = await w.get(address);
      const body = await bytesOf(answered);
      return answered.status !== 200 ? 'nothing' : body.equals(PNG) ? 'my own file' : 'what is not mine';
    };
    for (const address of nothing) expect([address, await gives(address)], address).toEqual([address, 'nothing']);
    expect(await gives(`${RELAY}/files/${id}/..%2f${theirs}`)).toBe('my own file');
    expect(await gives(`${RELAY}/files/${id}/backup/${theirs}`)).toBe('my own file');
    expect((await w.put(declared.uploadUrl, backup)).status).toBe(200);
    expect((await bytesOf(await w.get(mine))).equals(PNG)).toBe(true);
    expect([...w.files.staged.values()].map((file) => `${file.installId} ${file.subAccountId ?? ''} ${file.name}`).sort()).toEqual(['install_a sub_a mine.png', 'install_b sub_b theirs.png']);
    expect(await w.port(INSTALL_A).backups()).toEqual([]);
  });

  it('a file larger than the install may stage is refused before any byte is sent: no address is answered and nothing is staged, while one of exactly the limit is', async () => {
    const w = relayOf();
    const { stagedFileBytes } = await limitsSaid(w, INSTALL_A);
    const refused = await thrown(w.port(INSTALL_A).stage({ name: 'big.mp4', contentType: 'video/mp4', bytes: stagedFileBytes + 1 }));
    expect(refused.message).toMatch(new RegExp(String(stagedFileBytes + 1)));
    expect(w.files.staged.size).toBe(0);
    const exact = randomBytes(stagedFileBytes);
    expect((await bytesOf(await w.get(await w.stage(INSTALL_A, { name: 'fits.mp4', contentType: 'video/mp4', content: exact })))).equals(exact)).toBe(true);
    for (const bytes of [0, -1, 1.5]) await thrown(w.port(INSTALL_A).stage({ name: 'odd', contentType: 'image/png', bytes }));
    expect(w.files.staged.size).toBe(1);
  });

  it("the limits a relay holds an install to are the rule's, by its level: a staged file of 32 MB, 5 GB staged at once, kept 7 days at most, and backups of 50 GB in all at Instant and 1 TB at Approved; the relay says the limits FILE_LIMITS holds", async () => {
    const MB = 1024 * 1024;
    const GB = 1024 * MB;
    const staged = { stagedFileBytes: 32 * MB, stagedBytes: 5 * GB, stagedSeconds: 7 * 86_400 };
    expect(FILE_LIMITS).toEqual({ instant: { ...staged, backupBytes: 50 * GB }, approved: { ...staged, backupBytes: 1024 * GB } });
    const w = relayOf({ levels: { [INSTALL_B.id]: 'approved' } });
    const said = (level: FileLevel) => ({ stagedFileBytes: FILE_LIMITS[level].stagedFileBytes, stagedSeconds: FILE_LIMITS[level].stagedSeconds, backupBytes: FILE_LIMITS[level].backupBytes });
    expect({ instant: await limitsSaid(w, INSTALL_A), approved: await limitsSaid(w, INSTALL_B) }).toEqual({ instant: said('instant'), approved: said('approved') });
  });

  it("regression: a file too large to stage was not refused with 403, the relay answering the call 200 as an error of a provider: it is refused with 403, and the install is handed the relay's refusal", async () => {
    const w = relayOf();
    const { stagedFileBytes } = await limitsSaid(w, INSTALL_A);
    const refused = await thrown(w.port(INSTALL_A).stage({ name: 'big.mp4', contentType: 'video/mp4', bytes: stagedFileBytes + 1 }));
    expect([w.wire.at(-1)?.status, refused instanceof RelayRefusal ? refused.status : refused.name]).toEqual([403, 403]);
  });

  it('regression: the refusal of a file too large to stage said nothing of what would lift the limit: it says where to ask the relay for a higher level', async () => {
    const w = relayOf();
    const { stagedFileBytes } = await limitsSaid(w, INSTALL_A);
    const refused = await thrown(w.port(INSTALL_A).stage({ name: 'big.mp4', contentType: 'video/mp4', bytes: stagedFileBytes + 1 }));
    expect(refused.message).toMatch(new RegExp(`${RELAY}/account`));
  });

  it('regression: an install staged any number of files at once: the one past its level\'s count is refused with 403 coded limit (so an MMS waits), saying to wait for staged files to end or ask for more', async () => {
    const w = relayOf();
    const most = FILE_COUNTS.instant.stagedFiles;
    let refused: Error | null = null;
    for (let n = 0; n <= most && refused === null; n++) await w.stage(INSTALL_A, { name: `${n}.png`, contentType: 'image/png', content: Buffer.from([n % 256]) }).catch((error: unknown) => (refused = error instanceof Error ? Object.assign(error, { at: n }) : new Error(String(error))));
    const r = refused as (Error & { at?: number; status?: number; code?: string }) | null;
    expect({ at: r?.at, status: r?.status, code: r?.code, wait: /wait for staged files to end/.test(r?.message ?? ''), more: (r?.message ?? '').includes(`${RELAY}/account`) }).toEqual({ at: most, status: 403, code: 'limit', wait: true, more: true });
  });

  it('regression: an install declaring 161 files of 32 MB one after the other was answered an address for each, 5.03 GB where 5 GB at once is its limit: the files up to 5 GB are answered, the next is refused with 403 and how to ask for more, and once the addresses have ended unused it is answered', async () => {
    const w = relayOf();
    const { stagedFileBytes, stagedBytes } = FILE_LIMITS.instant;
    const fit = Math.floor(stagedBytes / stagedFileBytes);
    const declare = () => w.port(INSTALL_A).stage({ name: 'part.mp4', contentType: 'video/mp4', bytes: stagedFileBytes });
    let answered = 0;
    for (let n = 0; n < fit; n++) if ((await declare()).uploadUrl.startsWith(`${RELAY}/files/upload/`)) answered++;
    const refused = await thrown(declare());
    expect([answered, refused instanceof RelayRefusal ? refused.status : refused.message, /\/account/.test(refused.message)]).toEqual([fit, 403, true]);
    w.clock.now = T0 + 15 * MINUTE + 1_000;
    expect((await declare()).uploadUrl.startsWith(`${RELAY}/files/upload/`), 'a declaration once every address has ended unused').toBe(true);
  });

  it('an install whose balance at the relay is 0 is refused 402 `balance` before any upload address, for a staged file and for a backup, and nothing is staged or kept; one whose balance covers it is answered an address', async () => {
    const w = relayOf({ balances: { [INSTALL_A.id]: 0 } });
    const content = randomBytes(64);
    const backup = ageFile(64);
    const asks = (install: Install): Record<string, () => Promise<{ uploadUrl: string }>> => ({
      'a staged file': () => w.port(install).stage({ name: 'a.png', contentType: 'image/png', bytes: content.length, sha256: sha(content) }),
      'a backup': () => w.port(install).backupStart({ name: 'b.age', bytes: backup.length, sha256: sha(backup), encryption: { scheme: 'age-v1' } }),
    });
    const seen = async (install: Install) => {
      const said: Record<string, unknown> = {};
      for (const [what, ask] of Object.entries(asks(install))) {
        const from = w.wire.length;
        const outcome = await ask().then(
          (answered) => (answered.uploadUrl.startsWith(`${RELAY}/files/upload/`) ? 'an address' : `no address: ${JSON.stringify(answered)}`),
          (error: unknown) => (error instanceof RelayRefusal ? `${error.status} ${error.code ?? 'no code'}` : `refused, as no RelayRefusal: ${String(error)}`),
        );
        said[what] = { outcome, wire: w.wire.slice(from).map((entry) => `${entry.method}:${entry.status ?? 'none'}`) };
      }
      return said;
    };
    expect(await seen(INSTALL_A)).toEqual({ 'a staged file': { outcome: '402 balance', wire: ['stage:402'] }, 'a backup': { outcome: '402 balance', wire: ['backupStart:402'] } });
    expect([w.files.staged.size, w.files.kept.size]).toEqual([0, 0]);
    expect(await seen(INSTALL_B)).toEqual({ 'a staged file': { outcome: 'an address', wire: ['stage:200'] }, 'a backup': { outcome: 'an address', wire: ['backupStart:200'] } });
  });
});

describe('an MMS whose files the relay stages', () => {
  const PICTURE = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(2_000), Buffer.from([0xff, 0xd9])]);
  const CARD = Buffer.from('BEGIN:VCARD\nVERSION:3.0\nFN:Ada Lovelace\nEND:VCARD\n');
  const may = { timeoutMs: 10_000, mayWrite: () => true };
  const mms = (over: Partial<SendRequest> = {}): SendRequest => ({
    ref: '0197a3c2-0000-7000-8000-00000000f11e',
    channel: 'mms',
    to: '+15550100',
    from: '+12025550123',
    body: 'Here is your order.',
    purpose: 'informational:order',
    subAccountId: 'sub_acme',
    media: [
      { fileName: 'order.jpg', contentType: 'image/jpeg', contentBase64: PICTURE.toString('base64') },
      { fileName: 'ada.vcf', contentType: 'text/vcard', contentBase64: CARD.toString('base64') },
    ],
    ...over,
  });

  function texting(options: { holdsFiles?: boolean; releasable?: boolean; guard?: NonNullable<RelayOptions['guard']> } = {}) {
    const taken: SendRequest[] = [];
    const next: SendResult[] = [];
    const carrier: SendProvider = {
      send(request) {
        const outcome = next.shift();
        if (outcome !== undefined) return Promise.resolve(outcome);
        taken.push(request);
        return Promise.resolve({ status: 'sent', providerId: `MM${taken.length}` });
      },
      lookup: (ref) => Promise.resolve(taken.some((request) => request.ref === ref) ? { providerId: 'MM1' } : false),
    };
    const w = relayOf({ ...(options.guard ? { guard: options.guard } : {}), seams: (now) => [serve(sendSeam('mms'), servedSendProvider(carrier, now))] });
    const provider = relaySendProvider(w.connector(INSTALL_A), 'mms', undefined, {
      stage: (file, request) => {
        const given = { name: file.fileName, contentType: file.contentType, content: Buffer.from(file.contentBase64, 'base64'), ...(request.subAccountId === undefined ? {} : { subAccountId: request.subAccountId }) };
        if (options.holdsFiles === false) return Promise.resolve(null);
        return options.releasable === true ? stageReleasable(w.port(INSTALL_A), w.fetch, given) : stageFile(w.port(INSTALL_A), w.fetch, given);
      },
    });
    return { ...w, taken, next, provider };
  }
  const asked = (w: { wire: Wire[] }): string[] => w.wire.filter((entry) => entry.seam !== '').map((entry) => `${entry.seam}.${entry.method}:${entry.status ?? 'none'}`);

  const heldBy = (w: { files: { staged: ReadonlyMap<string, { installId: string; released?: true }> } }) => {
    const mine = [...w.files.staged.values()].filter((f) => f.installId === INSTALL_A.id);
    return { holding: mine.filter((f) => f.released !== true).length, released: mine.filter((f) => f.released === true).length };
  };
  const refOf = (n: number) => `0197a3c2-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;

  it('more MMS than the install may stage at once go one after another: each send taken releases its files, which hold no place and stay served until they expire', async () => {
    const w = texting({ releasable: true });
    const sends = FILE_COUNTS.instant.stagedFiles / 2 + 5;
    const answers = new Set<string>();
    for (let n = 0; n < sends; n++) answers.add((await w.provider.send(mms({ ref: refOf(n) }), may)).status);
    expect({ answers: [...answers], taken: w.taken.length, ...heldBy(w) }).toEqual({ answers: ['sent'], taken: sends, holding: 0, released: sends * 2 });
  });

  it("a send the carrier refuses, and one the relay refuses, drop their files at once; one whose outcome is not known keeps them staged, holding their place", async () => {
    let refuseSend = false;
    const w = texting({ releasable: true, guard: (_install, call) => Promise.resolve(refuseSend && call.seam === 'send.mms' ? { status: 403 as const, reason: 'MMS needs an Approved install.', code: 'level' } : null) });
    w.next.push({ status: 'refused', reason: 'The number cannot take a picture message.' });
    const carrierRefused = (await w.provider.send(mms({ ref: refOf(1) }), may)).status;
    const afterCarrier = heldBy(w);
    refuseSend = true;
    const relayRefused = (await w.provider.send(mms({ ref: refOf(2) }), may)).status;
    refuseSend = false;
    const afterRelay = heldBy(w);
    w.next.push({ status: 'uncertain' });
    const notKnown = (await w.provider.send(mms({ ref: refOf(3) }), may)).status;
    expect({ carrierRefused, afterCarrier, relayRefused, afterRelay, notKnown, afterNotKnown: heldBy(w) }).toEqual({
      carrierRefused: 'refused',
      afterCarrier: { holding: 0, released: 0 },
      relayRefused: 'refused',
      afterRelay: { holding: 0, released: 0 },
      notKnown: 'uncertain',
      afterNotKnown: { holding: 2, released: 0 },
    });
  });

  it("unstage frees a place at once: a file sent is served until it expires, one not sent and one declared and never sent are gone; another install's unstage is refused 404 and changes nothing; asked again it answers the same", async () => {
    const w = relayOf();
    const port = w.port(INSTALL_A);
    const most = FILE_COUNTS.instant.stagedFiles;
    const files: { id: string; url: string }[] = [];
    for (let n = 0; n < most - 1; n++) files.push(await stageReleasable(port, w.fetch, { name: `${n}.png`, contentType: 'image/png', content: Buffer.from([n % 256]) }));
    const declared = await port.stage({ name: 'never-sent.png', contentType: 'image/png', bytes: 1 });
    const full = await thrown(port.stage({ name: 'over.png', contentType: 'image/png', bytes: 1 }));
    const [sent, dropped, theirs] = files;
    if (!sent || !dropped || !theirs) throw new Error('nothing was staged');
    const other = await thrown(w.port(INSTALL_B).unstage({ id: theirs.id }));
    const answers = [await port.unstage({ id: sent.id, sent: true }), await port.unstage({ id: sent.id, sent: true }), await port.unstage({ id: dropped.id }), await port.unstage({ id: dropped.id }), await port.unstage({ id: declared.id })];
    const lateUpload = (await w.put(declared.uploadUrl, Buffer.from([1]))).status;
    const room = [];
    for (let n = 0; n < 3; n++) room.push(await port.stage({ name: `more-${n}.png`, contentType: 'image/png', bytes: 1 }).then(() => 'staged', (error: unknown) => (error instanceof RelayRefusal ? `${error.status} ${error.code ?? ''}` : String(error))));
    const servedNow = [(await w.get(sent.url)).status, (await w.get(dropped.url)).status, (await w.get(theirs.url)).status];
    w.clock.now += 3_601_000;
    const sentLater = (await w.get(sent.url)).status;
    expect({
      full: full instanceof RelayRefusal ? `${full.status} ${full.code ?? ''}` : full.message,
      other: other instanceof RelayRefusal ? other.status : other.message,
      answers: answers.map((a) => a.unstaged),
      lateUpload,
      room,
      servedNow,
      sentLater,
    }).toEqual({ full: '403 limit', other: 404, answers: [true, true, true, true, true], lateUpload: 404, room: ['staged', 'staged', 'staged'], servedNow: [200, 404, 200], sentLater: 404 });
  });

  it("each file goes as its address and no bytes travel inside a call: the carrier is handed an address on the relay that gives exactly the file, and a file that already names an address is left as it is", async () => {
    const w = texting();
    expect(await w.provider.send(mms(), may)).toEqual({ status: 'sent', providerId: 'MM1' });
    expect(asked(w)).toEqual(['relay.files.stage:200', 'relay.files.stage:200', 'send.mms.send:200']);
    const [arrived] = w.taken;
    expect(arrived?.media?.map((file) => [file.fileName, file.contentType, file.contentBase64, file.url?.startsWith(`${RELAY}/files/f_`)])).toEqual([['order.jpg', 'image/jpeg', '', true], ['ada.vcf', 'text/vcard', '', true]]);
    expect({ ...arrived, media: [] }).toEqual({ ...mms(), media: [] });
    for (const [n, content, type] of [[0, PICTURE, 'image/jpeg'], [1, CARD, 'text/vcard']] as const) {
      const fetched = await w.get(arrived?.media?.[n]?.url ?? '');
      expect([fetched.status, fetched.headers.get('content-type'), (await bytesOf(fetched)).equals(content)]).toEqual([200, type, true]);
    }
    for (const entry of w.wire.filter((sent) => sent.seam !== '')) expect(entry.sent.includes(PICTURE.toString('base64').slice(0, 200)) || entry.sent.includes(CARD.toString('base64')), `${entry.seam}.${entry.method} carrying a file`).toBe(false);
    expect(w.wire.filter((entry) => entry.method === 'PUT').map((entry) => entry.status)).toEqual([200, 200]);
    expect([...w.files.staged.values()].map((file) => [file.installId, file.subAccountId, file.name])).toEqual([['install_a', 'sub_acme', 'order.jpg'], ['install_a', 'sub_acme', 'ada.vcf']]);

    const elsewhere = { fileName: 'menu.pdf', contentType: 'application/pdf', contentBase64: '', url: 'https://files.example/menu.pdf' };
    const from = w.wire.length;
    expect((await w.provider.send(mms({ ref: '0197a3c2-0000-7000-8000-00000000f11f', media: [elsewhere] }), may)).status).toBe('sent');
    expect([asked({ wire: w.wire.slice(from) }), w.taken[1]?.media]).toEqual([['send.mms.send:200'], [elsewhere]]);
  });

  it('where the relay holds no files, each file goes inside the call as before: its bytes, and no address', async () => {
    const w = texting({ holdsFiles: false });
    expect(await w.provider.send(mms(), may)).toEqual({ status: 'sent', providerId: 'MM1' });
    expect(asked(w)).toEqual(['send.mms.send:200']);
    expect(w.taken).toEqual([mms()]);
    expect(w.files.staged.size).toBe(0);
  });

  const PASSES: readonly (readonly [number, string | undefined, string])[] = [
    [402, 'balance', "This install's relay balance cannot cover it: add funds at the relay."],
    [401, 'key', 'The relay key or the signature is not one the relay knows.'],
    [403, 'limit', 'This install has staged its limit of files for now.'],
    [403, 'suspended', 'This install is suspended: its account is under review.'],
    [429, undefined, 'Too many calls: try again shortly.'],
  ];
  const STANDS: readonly (readonly [number, string | undefined, string])[] = [
    [403, 'level', "relay.files needs an Approved install, and this one is Instant. The install's Owner applies for Approved at https://relay.test/account."],
    [403, undefined, 'This install may stage no file for that Sub-account.'],
  ];

  it("a file that cannot be staged ends nothing: with no answer from the relay, an answer that is not one, a lost answer, bytes that never arrive and each refusal whose cause passes, the message is not sent and may go again, and then goes once with its files staged again; a refusal that stands (`level`, a 403 with no code) ends it with the relay's reason", async () => {
    let refusing: { status: number; code: string | undefined; reason: string } | null = null;
    const w = texting({ guard: (_install, call) => Promise.resolve(refusing !== null && call.seam === 'relay.files' ? { status: refusing.status as 403, reason: refusing.reason, ...(refusing.code === undefined ? {} : { code: refusing.code }) } : null) });
    const waits: [string, () => void, () => void][] = [
      ['no answer', () => (w.state.down = true), () => (w.state.down = false)],
      ['an answer that is not one', () => (w.state.garble = 1), () => (w.state.garble = 0)],
      ['a lost answer', () => (w.state.lose = 1), () => (w.state.lose = 0)],
      ["a file's bytes never arriving", () => (w.state.dropUploads = true), () => (w.state.dropUploads = false)],
      ...PASSES.map(([status, code, reason]): [string, () => void, () => void] => [`${status} ${code ?? 'no code'}`, () => (refusing = { status, code, reason }), () => (refusing = null)]),
    ];
    for (const [n, [what, misbehave, recover]] of waits.entries()) {
      const request = mms({ ref: `0197a3c2-0000-7000-8000-0000000000${String(n).padStart(2, '0')}` });
      const before = w.taken.length;
      misbehave();
      const waiting = await w.provider.send(request, may);
      recover();
      expect([what, waiting.status, w.taken.length - before], what).toEqual([what, 'unavailable', 0]);
      const from = w.wire.length;
      const held = new Set(w.files.staged.keys());
      expect([what, (await w.provider.send(request, may)).status, w.taken.length - before], what).toEqual([what, 'sent', 1]);
      expect(asked({ wire: w.wire.slice(from) }), what).toEqual(['relay.files.stage:200', 'relay.files.stage:200', 'send.mms.send:200']);
      const addresses = w.taken.at(-1)?.media?.map((file) => idOf(file.url ?? '')) ?? [];
      expect([addresses.length, addresses.some((id) => held.has(id))], `${what}: the files the carrier is handed were staged for this try`).toEqual([2, false]);
      expect((await bytesOf(await w.get(w.taken.at(-1)?.media?.[0]?.url ?? ''))).equals(PICTURE), what).toBe(true);
    }
    for (const [status, code, reason] of STANDS) {
      const before = w.taken.length;
      refusing = { status, code, reason };
      const ended = await w.provider.send(mms({ ref: `0197a3c2-0000-7000-8000-0000000000${code === undefined ? 'e1' : 'e2'}` }), may);
      refusing = null;
      expect([ended, w.taken.length - before]).toEqual([{ status: 'refused', reason, code: `relay_${status}` }, 0]);
    }
  });

  it("regression: an MMS whose file is too large for the install to stage waited and was tried again: it fails at once with the relay's reason, which says how to ask for more, and the carrier has nothing", async () => {
    const w = texting();
    const { stagedFileBytes } = await limitsSaid(w, INSTALL_A);
    const big = { fileName: 'big.mp4', contentType: 'video/mp4', contentBase64: Buffer.alloc(stagedFileBytes + 1).toString('base64') };
    const ended = await w.provider.send(mms({ media: [big] }), may);
    expect([ended.status, ended.status === 'refused' ? [ended.code, /\/account/.test(ended.reason)] : ended, w.taken.length]).toEqual(['refused', ['relay_403', true], 0]);
  });

  it('regression: an MMS the relay refused at the stage for a cause that passes waited with no reason kept, so it could not fail with the reason the relay gave last: it waits with that reason', async () => {
    const reason = "This install's relay balance cannot cover it: add funds at the relay.";
    const w = texting({ guard: (_install, call) => Promise.resolve(call.seam === 'relay.files' ? { status: 402, reason } : null) });
    expect(await w.provider.send(mms(), may)).toEqual({ status: 'unavailable', reason });
  });
});

const OWNER = 'Owner of Harbor';
const HARBOR_ADMIN = 'Admin of Harbor';
const SAM = 'Sam';
const RETURN = 'https://app.harbor-digital.example/agency/settings/relay';
const TOOLS = ['relay-backups.start', 'relay-backups.list', 'relay-backups.fetch', 'relay-backups.delete'] as const;

const code = (o: Outcome): string => (o.ok ? 'ok' : o.error.code);
function ok<T = Record<string, unknown>>(outcome: Outcome, what: string): T {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  return outcome.data as T;
}
const at = (h: Harness, who: string, subAccount: string | null = null): Driver => h.as(who, { subAccount }).driver('rest');
const tag = (): string => randomBytes(4).toString('hex');

interface Listed {
  id: string;
  name: string;
  bytes: number;
  sha256: string;
  scheme: string;
  keyHint: string | null;
  createdAt: string;
}
interface Message {
  id: string;
  conversationId: string;
  status: string;
  statusDetail: string | null;
}
interface Usage {
  id: string;
  item: string;
  direction: string;
  units: number;
  unitsOut: number;
  outcome: string;
  charge: { amountMicros: number; currency: string } | null;
  clientCharge: { amountMicros: number; currency: string } | null;
  ownProvider: boolean;
}

async function connect(h: Harness): Promise<void> {
  const started = ok<{ address: string }>(await at(h, OWNER).call('relay-connection.start', { returnsTo: RETURN }), 'starting a connect');
  const back = await h.fakes.relay.fetch(new Request(started.address));
  const returned = new URL(back.headers.get('location') ?? 'https://none.invalid/');
  ok(await at(h, OWNER).call('relay-connection.finish', { code: returned.searchParams.get('code') ?? '', state: returned.searchParams.get('state') ?? '' }), 'finishing the connect');
}
const declaring = (content: Uint8Array, scheme: 'age-v1' | 'other' = 'other', name = `mados-${tag()}.backup`) => ({ name, bytes: content.length, sha256: sha(content), scheme });
const upload = (h: Harness, url: string, content: Uint8Array): Promise<Response> => h.fakes.relay.fetch(new Request(url, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.from(content) }));
async function keepThrough(h: Harness, driver: Driver, content: Uint8Array, scheme: 'age-v1' | 'other' = 'other'): Promise<string> {
  const started = ok<{ id: string; uploadUrl: string }>(await driver.call('relay-backups.start', declaring(content, scheme)), 'starting a backup');
  const sent = await upload(h, started.uploadUrl, content);
  if (sent.status !== 200) throw new Error(`the relay answered ${sent.status} to the backup's bytes`);
  return started.id;
}
const listed = async (driver: Driver): Promise<Listed[]> => ok<{ backups: Listed[] }>(await driver.call('relay-backups.list', {}), 'listing the backups').backups;
const keptAtRelay = (h: Harness): string[] => [...h.fakes.relay.files.kept.keys()].sort();
async function recorded(h: Harness): Promise<{ relayId: string; status: string; account: string }[]> {
  const { rows } = await h.pools.admin.query<{ relay_id: string; status: string; account_id: string }>("SELECT data->>'relayId' AS relay_id, data->>'status' AS status, account_id::text FROM platform_objects WHERE kind = 'relay-backup' AND deleted_at IS NULL ORDER BY created_at, id");
  return rows.map((row) => ({ relayId: row.relay_id, status: row.status, account: row.account_id }));
}
const filesCalls = (h: Harness, since: number): string[] => h.fakes.relay.calls.slice(since).filter((call) => call.seam === 'relay.files').map((call) => `${call.method ?? '?'}:${call.status ?? 'none'}`);

async function tablesHolding(h: Harness, text: string): Promise<string[]> {
  const { rows: tables } = await h.pools.admin.query<{ name: string }>(
    "SELECT quote_ident(table_schema) || '.' || quote_ident(table_name) AS name FROM information_schema.tables WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema') AND table_schema NOT LIKE 'pg\\_%' ORDER BY 1",
  );
  expect(tables.length, 'tables searched').toBeGreaterThan(50);
  const found: string[] = [];
  for (const { name } of tables) {
    const { rows } = await h.pools.admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${name} t WHERE strpos(t::text, $1) > 0 OR strpos(t::text, $2) > 0`, [text, Buffer.from(text, 'utf8').toString('hex')]);
    if ((rows[0]?.n ?? 0) > 0) found.push(name);
  }
  return found;
}

describe("the install's backups at its relay, through the tools", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await established(await boot({ template: await acceptanceTemplate(), engine: true }));
    ok(await at(h, OWNER).call('wallet.topups.create', { amount: { amountMicros: 500_000_000, currency: 'USD' } }), "topping up Harbor's Wallet");
    await connect(h);
  }, 10 * MINUTE);
  afterAll(async () => {
    await h?.close();
  });

  async function withRole<T>(name: string, rights: Record<string, RoleAction[]>, fn: () => Promise<T>): Promise<T> {
    const as = await h.tenant(OWNER, null);
    const role = await h.roles.create(as, { name: `${name} ${tag()}`, rights });
    if (!role.id) throw new Error('the Role has no id');
    await h.roles.assign(as, h.world.user(HARBOR_ADMIN).id, { roleId: role.id });
    try {
      return await fn();
    } finally {
      await h.roles.assign(await h.tenant(OWNER, null), h.world.user(HARBOR_ADMIN).id, { builtIn: 'admin' });
    }
  }
  const RIGHT = { module: 'settings', action: 'manage-settings' } as const;
  const onlyIt = (): Record<string, RoleAction[]> => ({ [RIGHT.module]: ROLE_ACTIONS.filter((a) => a === 'view' || a === RIGHT.action) });
  function allButIt(): Record<string, RoleAction[]> {
    const modules = new Set([...h.registry.tools.map((tool) => tool.permission.module), 'operations', RIGHT.module]);
    return Object.fromEntries([...modules].map((module) => [module, ROLE_ACTIONS.filter((a) => module !== RIGHT.module || a !== RIGHT.action)]));
  }
  const operator = (): Driver => {
    const [driver] = h.staffOperator().drivers;
    if (!driver) throw new Error('an Operator has no driver');
    return driver;
  };

  it("who may keep, list, fetch and delete a backup: whoever may change provider settings in the Account this install's setup made, and an Operator of this install; nobody of any other Account, nobody without that right, no Operator a customer let in, no key and no agent that is not theirs, and none of them reaches the relay or changes what is kept", async () => {
    const content = envelope();
    const mine = await keepThrough(h, at(h, OWNER), content);
    const key = ok<{ key: { id: string }; secret: string }>(await at(h, OWNER).call('keys.create', { name: `master ${tag()}`, kind: 'master' }), "the Owner's master key");

    const takes = async (driver: Driver): Promise<Record<string, string>> => {
      const reach = (o: Outcome): string => (o.ok || o.error.code === 'approval_required' ? 'ok' : o.error.code);
      return {
        start: reach(await driver.call('relay-backups.start', declaring(content))),
        list: reach(await driver.call('relay-backups.list', {})),
        fetch: reach(await driver.call('relay-backups.fetch', { id: mine })),
        delete: reach(await driver.call('relay-backups.delete', { id: 'b_nobodykeepsthisone' })),
      };
    };
    const ALL = (answer: string) => ({ start: answer, list: answer, fetch: answer, delete: answer });

    const may: Record<string, unknown> = {};
    for (const driver of h.as(OWNER).drivers) may[`Harbor's Owner over ${driver.surface}`] = await takes(driver);
    may["Harbor's Admin, on the built-in Admin Role"] = await takes(at(h, HARBOR_ADMIN));
    may['a User of Harbor whose Role holds that right alone'] = await withRole('Provider settings only', onlyIt(), () => takes(at(h, HARBOR_ADMIN)));
    may['an Operator of this install'] = await takes(operator());
    may["the Owner's Connected assistant, over MCP"] = await takes(h.assistant(OWNER).driver('mcp'));
    expect(may).toEqual(Object.fromEntries(Object.keys(may).map((who) => [who, ALL('ok')])));
    expect((await listed(at(h, HARBOR_ADMIN))).map((backup) => backup.id)).toContain(mine);
    expect((await listed(operator())).map((backup) => backup.id)).toContain(mine);

    const before = { relay: keptAtRelay(h), recorded: await recorded(h) };
    const relayAt = h.fakes.relay.calls.length;
    const others: { who: string; drivers: readonly Driver[]; code: string }[] = [
      { who: 'Sam, a User of Harbor without that right, at Account scope', drivers: h.as(SAM).drivers, code: 'forbidden' },
      { who: "Harbor's Owner in a Sub-account", drivers: h.as(OWNER, { subAccount: 'Acme' }).drivers, code: 'forbidden' },
      { who: 'the Owner of another Account, who holds that right there', drivers: h.as('Owner of Juniper').drivers, code: 'forbidden' },
      { who: "the Connected assistant of another Account's Owner", drivers: h.assistant('Owner of Juniper').drivers, code: 'forbidden' },
      { who: "the in-app assistant of another Account's Owner", drivers: h.inAppAssistant('Owner of Juniper').drivers, code: 'forbidden' },
      { who: "Sam's Connected assistant", drivers: h.assistant(SAM).drivers, code: 'forbidden' },
      { who: 'an Operator a customer let into another Account, to change', drivers: h.operator('Juniper', { subAccount: 'Juniper', mode: 'change' }).drivers, code: 'forbidden' },
      { who: 'an Operator let into a Sub-account of Harbor, to change', drivers: h.operator('Harbor', { subAccount: 'Acme', mode: 'change' }).drivers, code: 'forbidden' },
      { who: "a Routine of Harbor's Owner", drivers: h.routine(OWNER).drivers, code: 'forbidden' },
      { who: 'a Live AI agent', drivers: h.liveAgent('Acme').drivers, code: 'forbidden' },
      { who: 'an Import', drivers: h.importer('Acme').drivers, code: 'forbidden' },
      { who: "Harbor's master key", drivers: h.app({ id: key.key.id, secret: key.secret }, { subAccount: null, brand: 'Harbor Digital' }).drivers, code: 'forbidden' },
      { who: 'no one signed in', drivers: h.anonymous('Harbor Digital').drivers, code: 'unauthenticated' },
    ];
    const seen: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const other of others) {
      expect(other.drivers.length, `${other.who}: ways in`).toBeGreaterThan(0);
      for (const driver of other.drivers) {
        seen[`${other.who} over ${driver.surface}`] = { ...(await takes(driver)), deleteMine: code(await driver.call('relay-backups.delete', { id: mine })) };
        expected[`${other.who} over ${driver.surface}`] = { ...ALL(other.code), deleteMine: other.code };
      }
    }
    seen['a User of Harbor who holds every right but that one'] = await withRole('Everything but provider settings', allButIt(), async () => ({ ...(await takes(at(h, HARBOR_ADMIN))), deleteMine: code(await at(h, HARBOR_ADMIN).call('relay-backups.delete', { id: mine })) }));
    expected['a User of Harbor who holds every right but that one'] = { ...ALL('forbidden'), deleteMine: 'forbidden' };
    expect(seen).toEqual(expected);
    expect(filesCalls(h, relayAt)).toEqual([]);
    expect({ relay: keptAtRelay(h), recorded: await recorded(h) }).toEqual(before);
    const address = ok<{ url: string }>(await at(h, OWNER).call('relay-backups.fetch', { id: mine }), 'the Owner fetching it');
    expect((await bytesOf(await h.fakes.relay.fetch(new Request(address.url)))).equals(content)).toBe(true);
  }, 300_000);

  it("a backup's bytes go straight to the relay and come back to the byte, and never pass through the install: no tool takes them, and after a start, the upload, a list, a fetch and a delete they are in no answer, no row of the database (the Activity log and the events among them) and no log line", async () => {
    const takesIn = (name: string): string[] => {
      const tool = h.registry.get(name);
      if (!tool) throw new Error(`${name} is not registered`);
      return Object.keys(inputJsonSchema(tool)['properties'] ?? {}).sort();
    };
    const inputs = Object.fromEntries(TOOLS.map((name) => [name, takesIn(name)]));
    expect(inputs).toEqual({ 'relay-backups.start': ['bytes', 'keyHint', 'name', 'scheme', 'sha256'], 'relay-backups.list': [], 'relay-backups.fetch': ['id'], 'relay-backups.delete': ['id'] });

    const marker = `MARKER-${randomBytes(24).toString('hex')}`;
    const content = Buffer.concat([ageFile(200), Buffer.from(marker), randomBytes(2_000)]);
    const copies = [marker, content.toString('base64').slice(0, 120), content.subarray(content.indexOf(marker)).toString('base64').slice(4, 60), Buffer.from(marker).toString('base64').slice(0, 40)];
    const shown: string[] = [];
    const show = (what: string, value: unknown) => void shown.push(`${what}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
    const logged: string[] = [];
    const spies = [
      ...(['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(args.map((arg) => inspect(arg, { depth: 8 })).join(' ')))),
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => (logged.push(String(chunk)), true)),
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => (logged.push(String(chunk)), true)),
    ];
    const errorsAt = h.unexpectedErrors.length;
    const relayAt = h.fakes.relay.calls.length;
    const back: { id: string; bytes: Buffer | null } = { id: '', bytes: null };
    try {
      const owner = at(h, OWNER);
      const withBytes = await owner.call('relay-backups.start', { ...declaring(content, 'age-v1', 'mados-2026-11-11.sql.age'), keyHint: 'owner-2026', contentBase64: content.toString('base64'), content: content.toString('base64') });
      show('start, handed the bytes too', withBytes);
      if (!withBytes.ok) expect(withBytes.error.code).toBe('invalid_input');
      const started = withBytes.ok ? (withBytes.data as { id: string; uploadUrl: string }) : ok<{ id: string; uploadUrl: string }>(await owner.call('relay-backups.start', { ...declaring(content, 'age-v1', 'mados-2026-11-11.sql.age'), keyHint: 'owner-2026' }), 'starting the backup');
      show('start', started);
      const { id } = started;
      back.id = id;
      expect(started.uploadUrl.startsWith(`${h.fakes.relay.url}/files/upload/`)).toBe(true);
      expect((await listed(owner)).map((backup) => backup.id)).not.toContain(id);
      const sent = await upload(h, started.uploadUrl, content);
      expect([sent.status, await sent.json()]).toEqual([200, { id, bytes: content.length, sha256: sha(content) }]);
      const list = await owner.call('relay-backups.list', {});
      show('list', list);
      expect(ok<{ backups: Listed[] }>(list, 'listing').backups.find((backup) => backup.id === id)).toMatchObject({ id, name: 'mados-2026-11-11.sql.age', bytes: content.length, sha256: sha(content), scheme: 'age-v1', keyHint: 'owner-2026' });
      show('list (CLI)', await h.as(OWNER).driver('cli').call('relay-backups.list', {}));
      show("list (the Owner's assistant, MCP)", await h.assistant(OWNER).driver('mcp').call('relay-backups.list', {}));
      const fetched = await owner.call('relay-backups.fetch', { id });
      show('fetch', fetched);
      const address = ok<{ url: string; expiresAt: string; bytes: number; sha256: string }>(fetched, 'fetching');
      expect(address).toMatchObject({ bytes: content.length, sha256: sha(content) });
      expect(Math.abs(Date.parse(address.expiresAt) - (h.clock.now() + 15 * MINUTE)), 'how far its end is from 15 minutes on').toBeLessThan(30_000);
      expect(address.url.startsWith(`${h.fakes.relay.url}/files/backup/`)).toBe(true);
      back.bytes = await bytesOf(await h.fakes.relay.fetch(new Request(address.url)));
      show('the Activity log', await owner.call('activity-log.list', { limit: 200 }));
      show("the Admin's Activity log", await at(h, HARBOR_ADMIN).call('activity-log.list', { limit: 200 }));
      await h.engine?.settle();
      for (const copy of copies) expect(await tablesHolding(h, copy), `tables holding the backup's bytes (${copy.slice(0, 16)}...)`).toEqual([]);
      expect(await tablesHolding(h, sha(content))).toContain('public.platform_objects');
      show('delete', await owner.call('relay-backups.delete', { id }));
      show('list after the delete', await owner.call('relay-backups.list', {}));
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(back.bytes?.equals(content)).toBe(true);
    expect(shown.length).toBeGreaterThan(8);
    for (const copy of copies) {
      for (const line of shown) expect(line.includes(copy), `the backup's bytes in ${line.slice(0, 60)}`).toBe(false);
      for (const line of logged) expect(line.includes(copy), `the backup's bytes in a log line: ${line.slice(0, 100)}`).toBe(false);
      for (const error of h.unexpectedErrors.slice(errorsAt)) expect(inspect(error, { depth: 8 }).includes(copy), `the backup's bytes in an error the runtime hid (${error.tool})`).toBe(false);
    }
    expect(new Set(filesCalls(h, relayAt))).toEqual(new Set(['backupStart:200', 'backups:200', 'backupFetch:200', 'backupDelete:200']));
    expect(keptAtRelay(h)).not.toContain(back.id);
    expect((await recorded(h)).filter((backup) => backup.relayId === back.id).map((backup) => backup.status)).toEqual(['deleted']);
    expect((await listed(at(h, OWNER))).map((backup) => backup.id)).not.toContain(back.id);
  }, 300_000);

  it("the relay misbehaving at each backup tool: with no answer, an answer that is not one and each refusal, the tool is refused in plain words (the relay's own reason where it gave one), records nothing and removes nothing, and the same call goes through once the relay is itself", async () => {
    const owner = at(h, OWNER);
    const content = envelope();
    const mine = await keepThrough(h, owner, content);
    const before = { relay: keptAtRelay(h), recorded: await recorded(h) };
    const calls: [string, () => Promise<Outcome>][] = [
      ['start', () => owner.call('relay-backups.start', declaring(content))],
      ['list', () => owner.call('relay-backups.list', {})],
      ['fetch', () => owner.call('relay-backups.fetch', { id: mine })],
      ['delete', () => owner.call('relay-backups.delete', { id: mine })],
    ];
    const REFUSALS: readonly (readonly [number, string | undefined, string])[] = [
      [402, 'balance', "This install's relay balance cannot cover it: add funds at the relay."],
      [401, 'key', 'The relay key or the signature is not one the relay knows.'],
      [403, 'limit', 'This install keeps as many backups as its level allows: delete one, or apply for Approved.'],
      [403, 'suspended', 'This install is suspended: its account is under review.'],
      [403, 'level', "relay.files needs an Approved install, and this one is Instant. The install's Owner applies for Approved at the relay."],
      [403, undefined, 'A rule of the relay keeps no backup for this install.'],
      [429, undefined, 'Too many calls: try again shortly.'],
    ];
    const seen: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    const SILENT = { start: 'did not answer', list: 'did not answer', fetch: 'did not answer', delete: 'did not answer' };
    const tried = async (what: string, misbehave: () => void, recover: () => void, tells: (message: string) => string) => {
      const out: Record<string, string> = {};
      for (const [tool, call] of calls) {
        misbehave();
        let outcome: Outcome;
        try {
          outcome = await call();
        } finally {
          recover();
        }
        out[tool] = outcome.ok ? 'ok' : tells(outcome.error.message);
      }
      seen[what] = out;
    };
    const silence = (message: string) => (/did not answer/.test(message) ? 'did not answer' : message);
    await tried('no answer', () => h.fakes.relay.down(true), () => h.fakes.relay.down(false), silence);
    expected['no answer'] = SILENT;
    await tried('an answer that is not one', () => h.fakes.relay.garbleNext(1), () => h.fakes.relay.garbleNext(0), silence);
    expected['an answer that is not one'] = SILENT;
    for (const [status, reasonCode, reason] of REFUSALS) {
      const what = `${status} ${reasonCode ?? 'no code'}`;
      await tried(what, () => h.fakes.relay.refuseNext(status as 403, reason, 100_000, reasonCode), () => h.fakes.relay.refuseNext(402, '', 0), (message) => (message.includes(reason) ? "the relay's reason" : message));
      expected[what] = { start: "the relay's reason", list: "the relay's reason", fetch: "the relay's reason", delete: "the relay's reason" };
    }
    expect(seen).toEqual(expected);
    expect({ relay: keptAtRelay(h), recorded: await recorded(h) }).toEqual(before);

    h.fakes.relay.loseNext(1);
    const lost = await owner.call('relay-backups.start', declaring(content));
    h.fakes.relay.loseNext(0);
    expect(code(lost)).toBe('invalid_input');
    expect({ relay: keptAtRelay(h), recorded: await recorded(h) }).toEqual(before);
    expect((await listed(owner)).map((backup) => backup.id).sort()).toEqual(before.relay);

    const mark = h.fakes.relay.calls.length;
    const again = await keepThrough(h, owner, content);
    expect((await listed(owner)).map((backup) => backup.id).sort()).toEqual([...before.relay, again].sort());
    ok(await owner.call('relay-backups.fetch', { id: mine }), 'fetching once the relay answers');
    h.fakes.relay.loseNext(1);
    const lostDelete = await owner.call('relay-backups.delete', { id: mine });
    h.fakes.relay.loseNext(0);
    expect([code(lostDelete), keptAtRelay(h).includes(mine), (await recorded(h)).filter((backup) => backup.relayId === mine).map((backup) => backup.status)]).toEqual(['invalid_input', false, ['started']]);
    expect(ok<{ deleted: boolean }>(await owner.call('relay-backups.delete', { id: mine }), 'deleting again').deleted).toBe(true);
    expect(ok<{ deleted: boolean }>(await owner.call('relay-backups.delete', { id: mine }), 'deleting a third time').deleted).toBe(true);
    expect((await recorded(h)).filter((backup) => backup.relayId === mine).map((backup) => backup.status)).toEqual(['deleted']);
    expect(keptAtRelay(h)).toEqual([...before.relay.filter((id) => id !== mine), again].sort());
    expect(filesCalls(h, mark).filter((call) => call.startsWith('backupStart'))).toEqual(['backupStart:200']);
  }, 300_000);

  it('regression: a delete whose answer was lost told the Owner that nothing changed at the relay, when the backup was gone: it says whether it was deleted is not known, and to list the backups or delete again', async () => {
    const owner = at(h, OWNER);
    const mine = await keepThrough(h, owner, envelope());
    h.fakes.relay.loseNext(1);
    const lost = await owner.call('relay-backups.delete', { id: mine });
    h.fakes.relay.loseNext(0);
    expect(keptAtRelay(h)).not.toContain(mine);
    const said = lost.ok ? 'ok' : lost.error.message;
    expect({ nothingChanged: /nothing changed/.test(said), notKnown: /not known/.test(said), list: said.includes('relay-backups.list'), again: /delete it again/.test(said) }).toEqual({ nothingChanged: false, notKnown: true, list: true, again: true });
  }, 120_000);

  it("regression: fetching a backup the relay does not keep told the Owner the relay did not answer and to try again: it says the relay keeps no such backup", async () => {
    const outcome = await at(h, OWNER).call('relay-backups.fetch', { id: 'b_nobodykeepsthisone' });
    expect(outcome.ok ? 'ok' : outcome.error.message).toMatch(/no such backup/);
  }, 120_000);

  it("with the install's balance at the relay at 0, starting a backup is refused with the relay's reason and no upload address, the install records nothing, and once the balance covers it the same start is answered an address", async () => {
    const owner = at(h, OWNER);
    const content = envelope();
    const before = { relay: keptAtRelay(h), recorded: await recorded(h) };
    h.fakes.relay.standing({ balanceMicros: 0 });
    let refused: Outcome;
    try {
      refused = await owner.call('relay-backups.start', declaring(content));
    } finally {
      h.fakes.relay.standing({ balanceMicros: 25_000_000 });
    }
    expect([refused.ok ? 'answered' : /The relay refused: .*balance/i.test(refused.error.message), JSON.stringify(refused).includes('/files/upload/')]).toEqual([true, false]);
    expect({ relay: keptAtRelay(h), recorded: await recorded(h) }).toEqual(before);
    const started = ok<{ uploadUrl: string }>(await owner.call('relay-backups.start', declaring(content)), 'starting the backup once the balance covers it');
    expect(started.uploadUrl.includes('/files/upload/')).toBe(true);
  }, 120_000);

  describe('through the in-app assistant', () => {
    interface Card {
      id: string;
      tool: string;
      status: string;
    }
    interface Turn {
      chat: { id: string };
      message: { toolCalls: { tool: string; ok: boolean; error: { code: string; message: string } | null }[]; previews: Card[] };
    }
    async function ask(text: string, answers: readonly ModelAnswer[], input: Record<string, unknown>): Promise<Turn> {
      h.fakes.ai.script(answers);
      const errorsAt = h.unexpectedErrors.length;
      const outcome = await at(h, OWNER).call('assistant.messages.send', { text, ...input });
      if (!outcome.ok) throw new Error(`the Owner asking the assistant "${text}": ${JSON.stringify(outcome.error)} ${inspect(h.unexpectedErrors.slice(errorsAt), { depth: 4 }).slice(0, 2_000)}`);
      return outcome.data as Turn;
    }
    const did = (turn: Turn, tool: string) => ({ ran: turn.message.toolCalls.filter((c) => c.tool === tool && c.ok).length, cards: turn.message.previews.filter((c) => c.tool === tool && c.status === 'open').length });

    it("regression: asked to delete a backup, the in-app assistant answered nothing but that something went wrong, its card taking the backup's id for a Record's: with no mode and in Ask first the delete waits on a card, the backup is kept until the click, and the click deletes it", async () => {
      const seen: Record<string, unknown> = {};
      for (const [mode, input] of [['no mode', {}], ['Ask first', { mode: 'ask' }]] as const) {
        const mine = await keepThrough(h, at(h, OWNER), envelope());
        const turn = await ask('Delete that old backup at the relay', [{ tool: 'relay-backups.delete', input: { id: mine } }, { text: 'It waits for you.' }], input);
        const held = keptAtRelay(h).includes(mine);
        const card = turn.message.previews.find((c) => c.tool === 'relay-backups.delete' && c.status === 'open');
        const click = card === undefined ? 'no card to click' : code(await at(h, OWNER).call('assistant.previews.confirm', { id: card.id }));
        await h.engine?.settle();
        seen[mode] = { delete: did(turn, 'relay-backups.delete'), keptUntilTheClick: held, click, keptAfterTheClick: keptAtRelay(h).includes(mine) };
      }
      const CARD_FIRST = { delete: { ran: 0, cards: 1 }, keptUntilTheClick: true, click: 'ok', keptAfterTheClick: false };
      expect(seen).toEqual({ 'no mode': CARD_FIRST, 'Ask first': CARD_FIRST });
    }, 300_000);

    const DOWNLOAD_PATH = '/files/backup/';
    async function addressInChat(chatId: string): Promise<boolean> {
      const chat = ok<{ messages: unknown[] }>(await at(h, OWNER).call('assistant.chats.get', { id: chatId }), 'reading the chat');
      return JSON.stringify(chat).includes(DOWNLOAD_PATH);
    }
    async function askedFor(tool: 'relay-backups.delete' | 'relay-backups.fetch', input: Record<string, unknown>) {
      const content = envelope();
      const mine = await keepThrough(h, at(h, OWNER), content);
      const relayAt = h.fakes.relay.calls.length;
      const modelAt = h.fakes.ai.calls.length;
      const words = tool === 'relay-backups.delete' ? 'Delete our backup at the relay' : 'Give me the download address of our backup at the relay';
      const turn = await ask(words, [{ tool, input: { id: mine } }, { text: 'It waits for you.' }], input);
      await h.engine?.settle();
      const untilTheClick = {
        relay: filesCalls(h, relayAt).filter((call) => !call.startsWith('backups:')),
        kept: keptAtRelay(h).includes(mine),
        addressInTheAnswer: JSON.stringify(turn).includes(DOWNLOAD_PATH),
        addressInTheChat: await addressInChat(turn.chat.id),
        addressToTheModel: h.fakes.ai.calls.slice(modelAt).some((call) => call.prompt.includes(DOWNLOAD_PATH) || JSON.stringify(call.messages).includes(DOWNLOAD_PATH)),
      };
      const card = turn.message.previews.find((c) => c.tool === tool && c.status === 'open');
      const clicked = card === undefined ? null : await at(h, OWNER).call('assistant.previews.confirm', { id: card.id });
      await h.engine?.settle();
      let click = clicked === null ? 'no card to click' : code(clicked);
      if (clicked?.ok === true && tool === 'relay-backups.fetch') {
        const url = (clicked.data as { result?: { url?: unknown } } | null)?.result?.url;
        const fetched = typeof url === 'string' && url.includes(DOWNLOAD_PATH) ? await h.fakes.relay.fetch(new Request(url)) : null;
        click = fetched !== null && fetched.status === 200 && (await bytesOf(fetched)).equals(content) ? 'ok: the address gives the backup' : `ok, but no address that gives the backup: ${JSON.stringify(clicked.data)}`;
      }
      return { ...did(turn, tool), untilTheClick, click, keptAfterTheClick: keptAtRelay(h).includes(mine) };
    }
    const UNTIL_THE_CLICK = { relay: [], kept: true, addressInTheAnswer: false, addressInTheChat: false, addressToTheModel: false };

    it('in Auto, deleting a backup waits on a card: nothing reaches the relay and the backup is kept until the person clicks Create, and the click deletes it', async () => {
      expect(await askedFor('relay-backups.delete', { mode: 'auto' })).toEqual({ ran: 0, cards: 1, untilTheClick: UNTIL_THE_CLICK, click: 'ok', keptAfterTheClick: false });
    }, 300_000);

    it("in every mode (none, Ask first, Auto), fetching a backup waits on a card: no address is asked of the relay, and none is in the answer, the chat or the model's input until the person clicks Create; the click hands the person an address that gives the backup", async () => {
      const seen: Record<string, unknown> = {};
      for (const [mode, input] of [['no mode', {}], ['Ask first', { mode: 'ask' }], ['Auto', { mode: 'auto' }]] as const) seen[mode] = await askedFor('relay-backups.fetch', input);
      const CARD_FIRST = { ran: 0, cards: 1, untilTheClick: UNTIL_THE_CLICK, click: 'ok: the address gives the backup', keptAfterTheClick: true };
      expect(seen).toEqual({ 'no mode': CARD_FIRST, 'Ask first': CARD_FIRST, Auto: CARD_FIRST });
    }, 300_000);

    interface ChatMessage {
      role: string;
      status: string;
      text: string;
      previews: Card[];
      steps: { tool: string; ok: boolean }[];
    }
    async function texted(phone: string, words: string, answers: readonly ModelAnswer[]): Promise<ChatMessage> {
      const body = `${words} (${tag()})`;
      h.fakes.ai.script(answers);
      const taken = await h.fakes.sms.receive({ from: phone, to: ACME_MAIN, body });
      if (taken.status < 200 || taken.status >= 300) throw new Error(`the API did not take the text (status ${taken.status})`);
      return poll(async () => {
        await h.engine?.settle();
        const { chats } = ok<{ chats: { id: string }[] }>(await at(h, OWNER, 'Acme').call('assistant.chats.list', {}), "listing the Owner's chats in Acme");
        for (const chat of chats) {
          const { messages } = ok<{ messages: ChatMessage[] }>(await at(h, OWNER, 'Acme').call('assistant.chats.get', { id: chat.id }), 'reading the chat');
          const found = messages.findIndex((m) => m.role === 'user' && m.text === body);
          const answer = found < 0 ? undefined : messages[found + 1];
          if (answer?.role === 'assistant' && answer.status === 'done') return answer;
        }
        return null;
      }, `the assistant answering the text "${words}"`, 90_000);
    }

    let linking: Promise<string> | null = null;
    function linkedPhone(): Promise<string> {
      linking ??= (async () => {
        await readyToText(h, 0, { subAccount: 'Acme', admin: 'Acme Admin', number: ACME_MAIN, legalName: 'Acme LLC', topUp: false });
        const phone = `+1628${String(1_000_000 + (Date.now() % 8_999_999)).padStart(7, '0')}`;
        ok(await at(h, OWNER, 'Acme').call('assistant.dispatch.link', { phone }), 'asking for a code');
        await h.engine?.settle();
        const linkCode = /\b(\d{4,8})\b/.exec(h.fakes.sms.sent.filter((s) => s.to === phone).at(-1)?.body ?? '')?.[1] ?? '';
        expect(ok<{ status: string }>(await at(h, OWNER, 'Acme').call('assistant.dispatch.link', { phone, code: linkCode }), 'linking the phone').status).toBe('linked');
        return phone;
      })();
      return linking;
    }

    it("by text, none of the four backup tools runs and none leaves a card in the Owner's app: nothing is started, listed, fetched or deleted at the relay, while another write the same text asks for waits as a card", async () => {
      const phone = await linkedPhone();

      const content = envelope();
      const mine = await keepThrough(h, at(h, OWNER), content);
      const before = { relay: keptAtRelay(h), recorded: await recorded(h) };
      const relayAt = h.fakes.relay.calls.length;
      const asks: [string, string, Record<string, unknown>][] = [
        ['relay-backups.start', 'Start keeping a backup at the relay', declaring(content)],
        ['relay-backups.list', 'Which backups do we keep at the relay?', {}],
        ['relay-backups.fetch', 'Get me the address of our backup at the relay', { id: mine }],
        ['relay-backups.delete', 'Delete our backup at the relay', { id: mine }],
      ];
      for (const [tool, words, input] of asks) {
        const answer = await texted(phone, words, [{ tool, input }, { text: 'That is for the app, signed in.' }]);
        expect({ tool, ran: answer.steps.filter((step) => step.tool === tool && step.ok).length, cards: answer.previews.filter((card) => card.tool === tool).length }, `texted: ${words}`).toEqual({ tool, ran: 0, cards: 0 });
      }
      const ordinary = await texted(phone, 'Add a Contact called Texted', [{ tool: 'contacts.create', input: { firstName: `Texted ${tag()}` } }, { text: 'That waits for you in the app.' }]);
      expect({ ran: ordinary.steps.filter((step) => step.tool === 'contacts.create' && step.ok).length, cards: ordinary.previews.filter((card) => card.tool === 'contacts.create' && card.status === 'open').length }).toEqual({ ran: 0, cards: 1 });
      expect([filesCalls(h, relayAt), { relay: keptAtRelay(h), recorded: await recorded(h) }]).toEqual([[], before]);
    }, 300_000);

    it("by text, deleting and fetching a backup are refused with no card: neither runs, no card waits in the Owner's app, nothing is asked of the relay, the backup is kept, and no download address reaches the chat or the model", async () => {
      const phone = await linkedPhone();
      const mine = await keepThrough(h, at(h, OWNER), envelope());
      const seen: Record<string, unknown> = {};
      for (const [tool, words] of [['relay-backups.delete', 'Delete our backup at the relay'], ['relay-backups.fetch', 'Text me the download address of our backup at the relay']] as const) {
        const relayAt = h.fakes.relay.calls.length;
        const modelAt = h.fakes.ai.calls.length;
        const answer = await texted(phone, words, [{ tool, input: { id: mine } }, { text: 'That is for the app, signed in.' }]);
        seen[tool] = {
          tried: answer.steps.filter((step) => step.tool === tool).map((step) => (step.ok ? 'ran' : 'refused')),
          cards: answer.previews.filter((card) => card.tool === tool).length,
          relay: filesCalls(h, relayAt),
          kept: keptAtRelay(h).includes(mine),
          addressInTheAnswer: JSON.stringify(answer).includes('/files/backup/'),
          addressToTheModel: h.fakes.ai.calls.slice(modelAt).some((call) => call.prompt.includes('/files/backup/')),
          addressTexted: h.fakes.sms.sent.some((sent) => sent.to === phone && sent.body.includes('/files/backup/')),
        };
      }
      const REFUSED = { tried: ['refused'], cards: 0, relay: [], kept: true, addressInTheAnswer: false, addressToTheModel: false, addressTexted: false };
      expect(seen).toEqual({ 'relay-backups.delete': REFUSED, 'relay-backups.fetch': REFUSED });
    }, 300_000);
  });
});

describe('an MMS through the relay, sent with the real tools', () => {
  let h: Harness;
  let direct: Harness;
  const numbers = new Map<Harness, string>();
  const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(40_000), Buffer.from([0xff, 0xd9])]);

  interface Arrived {
    request: SendRequest;
    fetched: { url: string; status: number; type: string | null; bytes: Buffer }[];
  }
  const arrived: Arrived[] = [];
  const carrierBusy = { times: 0 };

  beforeAll(async () => {
    h = await established(await boot({ template: await acceptanceTemplate(), engine: true, relay: { texts: true } }));
    direct = await established(await boot({ template: await acceptanceTemplate(), engine: true }));
    for (const harness of [h, direct]) {
      await readyToText(harness);
      const accounts = ok<{ channelAccounts: { id: string; address: string | null }[] }>(await at(harness, OWNER, 'Acme').call('channel-accounts.list', {}), 'listing Channel accounts');
      numbers.set(harness, accounts.channelAccounts.find((a) => a.address === ACME_MAIN)?.id ?? '');
    }
    const carrier = h.fakes.sendProviders()['sms'];
    if (!carrier) throw new Error('the harness has no carrier for texts');
    const watching: SendProvider = {
      lookup: (ref) => carrier.lookup(ref),
      async send(request, options) {
        const fetched: Arrived['fetched'] = [];
        const media = [];
        for (const file of request.media ?? []) {
          if (file.url === undefined) {
            media.push(file);
            continue;
          }
          const response = await h.fakes.relay.fetch(new Request(file.url));
          const bytes = await bytesOf(response);
          fetched.push({ url: file.url, status: response.status, type: response.headers.get('content-type'), bytes });
          media.push({ fileName: file.fileName, contentType: file.contentType, contentBase64: bytes.toString('base64') });
        }
        arrived.push({ request, fetched });
        if (carrierBusy.times > 0) {
          carrierBusy.times--;
          return { status: 'unavailable', retryAfterSeconds: 60 };
        }
        return carrier.send(request.media === undefined ? request : { ...request, media }, options);
      },
    };
    for (const channel of ['sms', 'mms']) h.fakes.relay.serve(sendSeam(channel), servedSendProvider(watching));
  }, 10 * MINUTE);
  afterAll(async () => {
    await h?.close();
    await direct?.close();
  });

  let phones = 0;
  async function talkingTo(harness: Harness, name: string): Promise<{ contactId: string; phone: string; conversationId: string }> {
    const phone = `+1312555${String(1000 + ((Date.now() + ++phones * 41) % 9000)).padStart(4, '0')}`;
    const contact = ok<{ id: string }>(await at(harness, OWNER, 'Acme').call('contacts.create', { firstName: name, phone }), `adding ${name}`);
    const first = ok<Message>(await at(harness, SAM, 'Acme').call('conversations.send', { contactId: contact.id, channel: 'sms', channelAccountId: numbers.get(harness) ?? '', body: 'Hello from Acme.' }), 'a first text');
    await poll(async () => {
      await harness.engine?.settle();
      return harness.fakes.sms.sent.some((m) => m.to === phone) ? true : null;
    }, 'the first text at the carrier');
    return { contactId: contact.id, phone, conversationId: first.conversationId };
  }
  async function sendPicture(harness: Harness, conversationId: string, fileName: string, channel: 'mms' | 'sms' = 'mms'): Promise<Message> {
    const sam = at(harness, SAM, 'Acme');
    const file = ok<{ id: string; blocked: boolean }>(await sam.call('conversations.attachments.upload', { conversationId, fileName, contentType: 'image/jpeg', contentBase64: JPEG.toString('base64'), channel }), 'uploading the picture');
    return ok<Message>(await sam.call('conversations.send', { conversationId, channel, attachmentIds: [file.id] }), 'sending the picture');
  }
  const message = async (harness: Harness, id: string) => ok<Message>(await at(harness, SAM, 'Acme').call('conversations.messages.get', { id }), 'reading the message');
  const taken = (harness: Harness, phone: string) => harness.fakes.sms.sent.filter((m) => m.to === phone && (m.media?.length ?? 0) > 0);
  async function usage(harness: Harness): Promise<Usage[]> {
    return ok<{ usage: Usage[] }>(await at(harness, OWNER).call('wallet.usage.list', { subAccountId: harness.world.subAccount('Acme').id, limit: 200 }), "reading Acme's usage").usage;
  }
  async function linesSince(harness: Harness, before: ReadonlySet<string>): Promise<string[]> {
    return (await usage(harness))
      .filter((line) => !before.has(line.id))
      .map((line) => JSON.stringify({ item: line.item, direction: line.direction, units: line.units, unitsOut: line.unitsOut, outcome: line.outcome, charge: line.charge, clientCharge: line.clientCharge, ownProvider: line.ownProvider }))
      .sort();
  }
  const stageCalls = (since: number): string[] => h.fakes.relay.calls.slice(since).filter((call) => call.seam === 'relay.files' || (call.seam === 'send.mms' && call.method === 'send')).map((call) => `${call.seam ?? ''}.${call.method ?? ''}:${call.status ?? 'none'}`);
  const settle = async (harness: Harness) => {
    await harness.engine?.settle();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await harness.engine?.settle();
  };

  it("a picture sent through the relay is staged there for its Sub-account and goes as its address: the carrier fetches exactly the file, as an image, with no key; the Wallet's lines are those of the same picture sent directly, to the micro; the address is in no row of the install, another Sub-account reads nothing of the message, and after its hour the address gives nothing", async () => {
    const lines: Record<string, string[]> = {};
    const fileName = `order-${tag()}.jpg`;
    let through: { id: string; phone: string } | null = null;
    const relayAt = h.fakes.relay.calls.length;
    const arrivedAt = arrived.length;
    for (const [how, harness] of [['through the relay', h], ['directly', direct]] as const) {
      const ada = await talkingTo(harness, `Picture ${tag()}`);
      await settle(harness);
      const before = new Set((await usage(harness)).map((line) => line.id));
      const sent = await sendPicture(harness, ada.conversationId, fileName);
      await poll(async () => {
        await harness.engine?.settle();
        return taken(harness, ada.phone).length > 0 ? true : null;
      }, `the picture at the carrier, ${how}`);
      await poll(async () => ((await linesSince(harness, before)).some((line) => line.includes('"mms.out"') && /"outcome":"(settled|charged|charged_late)"/.test(line)) ? true : null), `the picture charged, ${how}`, 60_000).catch(async (error: unknown) => {
        throw new Error(`${String(error)}: the Wallet's lines are ${JSON.stringify(await linesSince(harness, before))}, the message ${JSON.stringify(await message(harness, sent.id)).slice(0, 400)}`);
      });
      await later(harness, 10 * MINUTE);
      expect(['sent', 'delivered'], how).toContain((await message(harness, sent.id)).status);
      expect(taken(harness, ada.phone).map((m) => m.media?.map((file) => [file.contentType, Buffer.from(file.contentBase64, 'base64').equals(JPEG)])), how).toEqual([[['image/jpeg', true]]]);
      lines[how] = await linesSince(harness, before);
      if (harness === h) through = { id: sent.id, phone: ada.phone };
    }
    expect(lines['through the relay']).toEqual(lines['directly']);
    expect(lines['directly']?.filter((line) => line.includes('"mms.out"')).length).toBe(1);

    expect(stageCalls(relayAt)).toEqual(['relay.files.stage:200', 'send.mms.send:200', 'relay.files.unstage:200']);
    expect(h.fakes.relay.calls.slice(relayAt).filter((call) => call.method === null && call.status === 200).length, "requests to the relay's file addresses: the upload and the carrier's fetch").toBe(2);
    const mine = arrived.slice(arrivedAt).filter((a) => a.request.channel === 'mms');
    expect(mine).toHaveLength(1);
    const file = mine[0]?.request.media?.[0];
    expect(mine[0]?.request.media).toEqual([{ fileName, contentType: 'image/jpeg', contentBase64: '', url: file?.url }]);
    expect(file?.url?.startsWith(`${h.fakes.relay.url}/files/f_`)).toBe(true);
    expect(mine[0]?.fetched.map((f) => [f.status, f.type, f.bytes.equals(JPEG)])).toEqual([[200, 'image/jpeg', true]]);
    const staged = h.fakes.relay.files.staged.get(idOf(file?.url ?? ''));
    expect(staged && [staged.installId, staged.subAccountId, staged.name, staged.contentType, Buffer.from(staged.content).equals(JPEG)]).toEqual(['install_harness', h.world.subAccount('Acme').id, fileName, 'image/jpeg', true]);

    expect(await tablesHolding(h, idOf(file?.url ?? ''))).toEqual([]);
    for (const [who, place] of [['Birch Admin', 'Birch'], ['Owner of Juniper', 'Juniper']] as const) {
      expect(code(await at(h, who, place).call('conversations.messages.get', { id: through?.id ?? '' })), who).toBe('not_found');
      expect(JSON.stringify(await at(h, who, place).call('activity-log.list', { limit: 200 })).includes(fileName), `${who}: the file's name in their Activity log`).toBe(false);
    }
    await later(h, HOUR + MINUTE);
    const ended = await h.fakes.relay.fetch(new Request(file?.url ?? ''));
    expect([ended.status, (await bytesOf(ended)).includes(JPEG.subarray(0, 64)), h.fakes.relay.files.staged.has(idOf(file?.url ?? ''))]).toEqual([404, false, false]);
  }, 480_000);

  it('regression: a picture sent on the sms Channel went through the relay with its bytes inside the call: its file is staged and goes as an address', async () => {
    const ada = await talkingTo(h, `On sms ${tag()}`);
    await settle(h);
    const arrivedAt = arrived.length;
    await sendPicture(h, ada.conversationId, 'on-sms.jpg', 'sms');
    await poll(async () => {
      await h.engine?.settle();
      return taken(h, ada.phone).length > 0 ? true : null;
    }, 'the picture at the carrier');
    const mine = arrived.slice(arrivedAt).filter((a) => (a.request.media?.length ?? 0) > 0);
    expect(mine.map((a) => a.request.media?.map((file) => [file.contentBase64 === '' ? 'no bytes' : 'its bytes', file.url === undefined ? 'no address' : 'an address']))).toEqual([[['no bytes', 'an address']]]);
  }, 180_000);

  it("a picture whose file cannot be staged, and one the carrier could not take after it was staged, each wait and go later, once: the file is staged again for the try that goes, the carrier has the picture once and the Wallet charges it once; a file the relay refuses for good fails the message with the relay's reason and charges nothing", async () => {
    const charged = async () => (await usage(h)).filter((line) => line.item === 'mms.out' && ['settled', 'charged', 'charged_late'].includes(line.outcome)).length;
    const went = async (phone: string, what: string) => {
      await poll(async () => {
        await later(h, MINUTE);
        return taken(h, phone).length > 0 ? true : null;
      }, what);
      await later(h, 10 * MINUTE);
    };

    const ada = await talkingTo(h, `Waits ${tag()}`);
    await settle(h);
    let before = await charged();
    let relayAt = h.fakes.relay.calls.length;
    h.fakes.relay.down(true);
    let sent: Message;
    try {
      sent = await sendPicture(h, ada.conversationId, 'waits.jpg');
      await settle(h);
      expect((await message(h, sent.id)).status).toBe('queued');
      await later(h, 90_000);
      expect([(await message(h, sent.id)).status, taken(h, ada.phone).length]).toEqual(['queued', 0]);
      expect(stageCalls(relayAt).filter((call) => call === 'relay.files.stage:none').length, 'stages asked of a relay that does not answer').toBeGreaterThan(1);
      expect(stageCalls(relayAt).filter((call) => call.startsWith('send.mms.send'))).toEqual([]);
    } finally {
      h.fakes.relay.down(false);
    }
    await went(ada.phone, 'the picture going once the relay answers');
    expect(['sent', 'delivered']).toContain((await message(h, sent.id)).status);
    expect(taken(h, ada.phone).map((m) => m.media?.map((file) => Buffer.from(file.contentBase64, 'base64').equals(JPEG)))).toEqual([[true]]);
    expect(stageCalls(relayAt).filter((call) => call.endsWith(':200'))).toEqual(['relay.files.stage:200', 'send.mms.send:200', 'relay.files.unstage:200']);
    await poll(async () => ((await charged()) > before ? true : null), 'the picture being charged');
    expect(await charged()).toBe(before + 1);

    const bob = await talkingTo(h, `Again ${tag()}`);
    await settle(h);
    before = await charged();
    relayAt = h.fakes.relay.calls.length;
    const arrivedAt = arrived.length;
    carrierBusy.times = 1;
    try {
      sent = await sendPicture(h, bob.conversationId, 'again.jpg');
      await settle(h);
      expect([(await message(h, sent.id)).status, taken(h, bob.phone).length]).toEqual(['queued', 0]);
      await went(bob.phone, 'the picture going on the next try');
    } finally {
      carrierBusy.times = 0;
    }
    const tries = arrived.slice(arrivedAt).filter((a) => a.request.channel === 'mms');
    expect(tries.map((a) => a.fetched.map((f) => [f.status, f.bytes.equals(JPEG)]))).toEqual([[[200, true]], [[200, true]]]);
    expect(new Set(tries.map((a) => a.request.media?.[0]?.url)).size, 'addresses the two tries carried').toBe(2);
    expect(new Set(tries.map((a) => a.request.ref)).size, 'references the two tries carried').toBe(1);
    expect(stageCalls(relayAt)).toEqual(['relay.files.stage:200', 'send.mms.send:200', 'relay.files.unstage:200', 'relay.files.stage:200', 'send.mms.send:200', 'relay.files.unstage:200']);
    const kept = tries.map((a) => h.fakes.relay.files.staged.get(idOf(a.request.media?.[0]?.url ?? '')));
    expect(kept.map((f) => (f === undefined ? 'gone' : f.released === true ? 'released, served' : 'holding a place'))).toEqual(['gone', 'released, served']);
    expect(taken(h, bob.phone)).toHaveLength(1);
    await poll(async () => ((await charged()) > before ? true : null), 'the picture being charged');
    await later(h, 10 * MINUTE);
    expect([await charged(), taken(h, bob.phone).length]).toEqual([before + 1, 1]);

    const eve = await talkingTo(h, `Refused ${tag()}`);
    await settle(h);
    before = await charged();
    relayAt = h.fakes.relay.calls.length;
    const reason = "relay.files needs an Approved install, and this one is Instant. The install's Owner applies for Approved at https://relay.harness.example/account.";
    h.fakes.relay.refuseNext(403, reason, 100_000, 'level');
    try {
      sent = await sendPicture(h, eve.conversationId, 'refused.jpg');
      await settle(h);
    } finally {
      h.fakes.relay.refuseNext(402, '', 0);
    }
    const failed = await message(h, sent.id);
    expect([failed.status, (failed.statusDetail ?? '').includes(reason), (failed.statusDetail ?? '').includes('relay_403')]).toEqual(['failed', true, true]);
    await later(h, 30 * MINUTE);
    expect([(await message(h, sent.id)).status, taken(h, eve.phone).length, await charged()]).toEqual(['failed', 0, before]);
    expect(stageCalls(relayAt)).toEqual(['relay.files.stage:403']);
  }, 480_000);
});

describe("the invariant suites' generator, for a text of a fixed length", () => {
  function drawn(schema: Record<string, unknown>, draws: number, ms: number): Promise<unknown[] | 'never ended'> {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./attack-relay-files-sample.ts', import.meta.url), { workerData: { schema, draws } });
      const timer = setTimeout(() => {
        void worker.terminate();
        resolve('never ended');
      }, ms);
      worker.once('message', (values: unknown[]) => {
        clearTimeout(timer);
        void worker.terminate();
        resolve(values);
      });
      worker.once('error', (error) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  it('a text of exactly 64 characters, and of 30 to 32, is made directly: every draw fits, and the draws end', async () => {
    const schema = {
      type: 'object',
      properties: { sha256: { type: 'string', minLength: 64, maxLength: 64 }, code: { type: 'string', minLength: 30, maxLength: 32 }, currency: { type: 'string', minLength: 3, maxLength: 3 }, note: { type: 'string', maxLength: 5 } },
      required: ['sha256', 'code', 'currency', 'note'],
    };
    const values = await drawn(schema, 300, 60_000);
    expect(values === 'never ended' ? values : values.length).toBe(300);
    if (values === 'never ended') return;
    const lengths = (key: string): number[] => values.map((value) => String((value as Record<string, unknown>)[key]).length);
    expect([Math.min(...lengths('sha256')), Math.max(...lengths('sha256'))]).toEqual([64, 64]);
    expect(Math.min(...lengths('code'))).toBeGreaterThanOrEqual(30);
    expect(Math.max(...lengths('code'))).toBeLessThanOrEqual(32);
    expect([Math.min(...lengths('currency')), Math.max(...lengths('currency'))]).toEqual([3, 3]);
    expect(Math.max(...lengths('note'))).toBeLessThanOrEqual(5);
    expect(values.some((value) => /[^\x20-\x7e]/.test(String((value as Record<string, unknown>)['sha256'])))).toBe(true);
  }, 120_000);
});
