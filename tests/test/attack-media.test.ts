// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { deflateSync } from 'node:zlib';
import { newId } from '@mados/shared';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Driver, Outcome } from '../src/drivers.ts';
import * as F from './attack-media.ts';
import { DOT_GIF, LOGO, LOGO_JPEG, b64, png, pngSize } from '../src/images.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
});
afterAll(async () => {
  await h.close();
});

const sam = (): Driver => h.as('Sam', { subAccount: 'Acme' }).driver('rest');
const assistant = (): Driver => h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');

function data<T>(outcome: Outcome, what: string): T {
  if (!outcome.ok) throw new Error(`${what}: ${outcome.error.code} ${outcome.error.message}`);
  return outcome.data as T;
}

interface File {
  id: string;
  name: string;
  folderId: string | null;
  deletedAt: string | null;
  publicUrl: string;
  contentType: string;
  size: number;
  width: number | null;
  height: number | null;
}

async function upload(d: Driver, name: string, bytes: Buffer, contentType: string, folderId?: string): Promise<File> {
  return data<File>(await d.call('media.files.upload', { name, contentType, contentBase64: b64(bytes), ...(folderId ? { folderId } : {}) }), `uploading ${name}`);
}

it('regression: an assistant deletes a folder of 25 files in one call without a person approving, past the 20-file limit media.files.delete keeps', async () => {
  const folder = data<{ id: string }>(await sam().call('media.folders.create', { name: 'Campaign 2026' }), 'creating the folder');
  const files: File[] = [];
  for (let i = 0; i < 25; i++) files.push(await upload(sam(), `banner-${i}.png`, LOGO, 'image/png', folder.id));
  const outcome = await assistant().call('media.folders.delete', { id: folder.id });
  const live = await Promise.all(files.map(async (f) => data<File>(await sam().call('media.files.get', { id: f.id }), 'reading a file').deletedAt));
  expect({ code: outcome.ok ? 'ok' : outcome.error.code, trashed: live.filter((d) => d !== null).length }).toEqual({ code: 'approval_required', trashed: 0 });
});

it('regression: the image editor refuses a JPEG (and a GIF): "only PNG images can be edited here for now"', async () => {
  for (const [name, bytes, type, size] of [['photo.jpg', LOGO_JPEG, 'image/jpeg', { width: 2, height: 4 }], ['dot.gif', DOT_GIF, 'image/gif', { width: 1, height: 1 }]] as const) {
    const file = await upload(sam(), name, bytes, type);
    const rotated = await sam().call('media.images.edit', { id: file.id, operations: [{ op: 'rotate', degrees: 90 }], saveAs: 'new-file', name: `rotated-${name}` });
    const made = data<File>(rotated, `rotating ${name}`);
    expect({ width: made.width, height: made.height }).toEqual(size);
  }
});

it("regression: where a file is used misses an email template that places it in its text, and one that adds a size to its address", async () => {
  const file = await upload(sam(), 'hero.png', LOGO, 'image/png');
  const owner = h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');
  const make = async (name: string, document: unknown) => data<{ id: string }>(await owner.call('email-templates.create', { name, subject: 'Hello', document }), `the template ${name}`).id;
  const ids = [
    await make('Plain', [{ type: 'image', props: { src: file.publicUrl, alt: 'Hero' } }]),
    await make('In text', [{ type: 'text', props: { html: `<p><img src="${file.publicUrl}" alt="Hero"></p>` } }]),
    await make('Sized', [{ type: 'image', props: { src: `${file.publicUrl}?w=200`, alt: 'Hero' } }]),
  ];
  const usedIn = data<{ usedIn: { id: string }[] }>(await sam().call('media.files.get', { id: file.id }), 'reading hero.png').usedIn.map((u) => u.id);
  expect([...usedIn].sort()).toEqual([...ids].sort());
});

const segment = (marker: number, body: readonly number[] | Buffer): Buffer =>
  Buffer.concat([Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff]), Buffer.from(body)]);

function withApp1(jpeg: Buffer, app1s: readonly Buffer[]): Buffer {
  const parts: Buffer[] = [jpeg.subarray(0, 2), ...app1s];
  let at = 2;
  while ((jpeg[at + 1] ?? 0xda) !== 0xda) {
    const length = jpeg.readUInt16BE(at + 2);
    if (jpeg[at + 1] !== 0xe1) parts.push(jpeg.subarray(at, at + 2 + length));
    at += 2 + length;
  }
  return Buffer.concat([...parts, jpeg.subarray(at)]);
}

const exifTurned = (orientation: number): Buffer =>
  segment(0xe1, Buffer.concat([Buffer.from('Exif\0\0MM\0\x2a\0\0\0\x08', 'latin1'), Buffer.from([0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0, 0, 0])]));
const XMP = segment(
  0xe1,
  Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/></x:xmpmeta>', 'latin1'),
);

it('regression: a JPEG cut short inside a table or frame header edits as an internal error, not as a damaged file', async () => {
  const start = Buffer.from([0xff, 0xd8]);
  const cut: [string, Buffer][] = [
    ['short-quant.jpg', Buffer.concat([start, segment(0xdb, [0x10, 1, 2, 3])])],
    ['short-frame.jpg', Buffer.concat([start, segment(0xc0, [8, 0])])],
    ['short-restart.jpg', Buffer.concat([start, segment(0xdd, [])])],
  ];
  const answers: Record<string, string> = {};
  for (const [name, bytes] of cut) {
    const file = await upload(sam(), name, bytes, 'image/jpeg');
    const outcome = await sam().call('media.images.edit', { id: file.id, operations: [{ op: 'rotate', degrees: 90 }], saveAs: 'version' });
    answers[name] = outcome.ok ? 'ok' : outcome.error.code === 'invalid_input' ? 'invalid_input' : `${outcome.error.code}: ${outcome.error.message}`;
  }
  expect(answers).toEqual({ 'short-quant.jpg': 'invalid_input', 'short-frame.jpg': 'invalid_input', 'short-restart.jpg': 'invalid_input' });
});

it('regression: a photo turned by its Exif orientation edits sideways when an XMP block follows the Exif one', async () => {
  const sizes: Record<string, unknown> = {};
  for (const [name, bytes] of [
    ['exif.jpg', withApp1(LOGO_JPEG, [exifTurned(6)])],
    ['exif-then-xmp.jpg', withApp1(LOGO_JPEG, [exifTurned(6), XMP])],
  ] as const) {
    const file = await upload(sam(), name, bytes, 'image/jpeg');
    const flips = [
      { op: 'flip', axis: 'horizontal' },
      { op: 'flip', axis: 'horizontal' },
    ];
    const made = data<File>(await sam().call('media.images.edit', { id: file.id, operations: flips, saveAs: 'new-file', name: `upright-${name}` }), `editing ${name}`);
    sizes[name] = { width: made.width, height: made.height };
  }
  expect(sizes).toEqual({ 'exif.jpg': { width: 2, height: 4 }, 'exif-then-xmp.jpg': { width: 2, height: 4 } });
});

it('regression: undoing a new folder trashes the folder alone, so the files in it are listed nowhere, and an assistant does it to 25 files with no approval', async () => {
  const folder = data<{ id: string }>(await sam().call('media.folders.create', { name: 'Spring sale' }), 'creating the folder');
  const ids: string[] = [];
  for (let i = 0; i < 25; i++) ids.push((await upload(sam(), `spring-${i}.png`, LOGO, 'image/png', folder.id)).id);
  const { rows } = await h.pools.migrator.query<{ id: string }>(
    'SELECT e.id FROM activity_log e JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id WHERE l.record_id = $1 ORDER BY e.at DESC LIMIT 1',
    [folder.id],
  );
  const outcome = await assistant().call('activity-log.undo', { entryId: rows[0]?.id });
  const listed = async (input: object) => data<{ files: { id: string }[] }>(await sam().call('media.files.list', { limit: 100, ...input }), 'listing').files.map((f) => f.id);
  const inFolder = await sam().call('media.files.list', { folderId: folder.id, limit: 100 });
  const trashed = await listed({ trash: true });
  const reachable = new Set([...(await listed({})), ...trashed, ...(inFolder.ok ? (inFolder.data as { files: { id: string }[] }).files.map((f) => f.id) : [])]);
  expect({
    listedSomewhere: ids.filter((id) => reachable.has(id)).length,
    trashedWithoutApproval: outcome.ok ? ids.filter((id) => trashed.includes(id)).length : 0,
  }).toEqual({ listedSomewhere: 25, trashedWithoutApproval: 0 });
});

function frameBombGif(dataBytes: number): Buffer {
  const out: number[] = [];
  let bits = 0;
  let held = 0;
  let size = 3;
  let next = 6;
  const put = (code: number) => {
    bits |= code << held;
    held += size;
    while (held >= 8) {
      out.push(bits & 255);
      bits >>>= 8;
      held -= 8;
    }
  };
  put(4);
  put(0);
  for (let c = 6; c < 4096; c++) {
    put(c);
    next++;
    if (next === 1 << size && size < 12) size++;
  }
  while (out.length < dataBytes) put(4095);
  const blocks: number[] = [];
  for (let i = 0; i < out.length; i += 255) {
    const part = out.slice(i, i + 255);
    blocks.push(part.length, ...part);
  }
  return Buffer.concat([
    Buffer.from('GIF89a', 'latin1'),
    Buffer.from([1, 0, 1, 0, 0x81, 0, 0, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 255, 0]),
    Buffer.from([0x2c, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 0, 2]),
    Buffer.from(blocks),
    Buffer.from([0, 0x3b]),
  ]);
}

it('regression: editing a tiny hostile image holds up every other call on the server for seconds', async () => {
  const dqt = segment(0xdb, [0, ...Array<number>(64).fill(1)]);
  const dht = segment(0xc4, [0x00, 1, ...Array<number>(15).fill(0), 0, 0x10, 1, ...Array<number>(15).fill(0), 0]);
  const frame = segment(0xc0, [8, 4000 >> 8, 4000 & 255, 4000 >> 8, 4000 & 255, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0]);
  const scan = segment(0xda, [3, 1, 0, 2, 0, 3, 0, 0, 63, 0]);
  const hostile: [string, Buffer, string][] = [
    ['empty-16mp.jpg', Buffer.concat([Buffer.from([0xff, 0xd8]), dqt, dht, frame, scan, Buffer.from([0xff, 0xd9])]), 'image/jpeg'],
    ['frame-bomb.gif', frameBombGif(400_000), 'image/gif'],
  ];
  const waits: Record<string, number> = {};
  for (const [name, bytes, type] of hostile) {
    const file = await upload(sam(), name, bytes, type);
    let last = Date.now();
    let worst = 0;
    const ticker = setInterval(() => {
      worst = Math.max(worst, Date.now() - last);
      last = Date.now();
    }, 20);
    await sam().call('media.images.edit', { id: file.id, operations: [{ op: 'crop', x: 0, y: 0, width: 1, height: 1 }], saveAs: 'new-file', name: `dot-${name}` });
    clearInterval(ticker);
    worst = Math.max(worst, Date.now() - last);
    waits[name] = worst < 500 ? 0 : worst;
  }
  expect(waits).toEqual({ 'empty-16mp.jpg': 0, 'frame-bomb.gif': 0 });
}, 120_000);

async function entryOf(objectId: string, action: string): Promise<string> {
  const { rows } = await h.pools.migrator.query<{ id: string }>(
    'SELECT e.id FROM activity_log e JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id WHERE l.record_id = $1 AND e.action = $2 ORDER BY e.at DESC, e.id DESC LIMIT 1',
    [objectId, action],
  );
  return rows[0]?.id ?? '';
}

const folder = async (name: string, parentId?: string): Promise<string> =>
  data<{ id: string }>(await sam().call('media.folders.create', { name, ...(parentId ? { parentId } : {}) }), `creating ${name}`).id;

async function places(ids: readonly string[]): Promise<string[]> {
  return Promise.all(
    ids.map(async (id) => {
      const file = data<File>(await sam().call('media.files.get', { id }), 'reading a file');
      return `${file.folderId ?? 'top'}:${file.deletedAt ? 'trash' : 'live'}`;
    }),
  );
}

it('regression: undoing a folder delete, or redoing the undo of a new folder, puts every file at the top level and leaves the folders empty', async () => {
  const outer = await folder('Outer tree');
  const inner = await folder('Inner tree', outer);
  const ids = [(await upload(sam(), 'o.png', LOGO, 'image/png', outer)).id, (await upload(sam(), 'i.png', LOGO, 'image/png', inner)).id];
  data(await sam().call('media.folders.delete', { id: outer }), 'deleting the folder');
  data(await sam().call('activity-log.undo', { entryId: await entryOf(outer, 'media.folders.delete') }), 'undoing the delete');
  const afterUndo = await places(ids);

  const outer2 = await folder('Outer made');
  const inner2 = await folder('Inner made', outer2);
  const ids2 = [(await upload(sam(), 'o2.png', LOGO, 'image/png', outer2)).id, (await upload(sam(), 'i2.png', LOGO, 'image/png', inner2)).id];
  const undone = data<{ entryId: string }>(await sam().call('activity-log.undo', { entryId: await entryOf(outer2, 'media.folders.create') }), 'undoing the new folder');
  data(await sam().call('activity-log.undo', { entryId: undone.entryId }), 'redoing it');
  const afterRedo = await places(ids2);
  expect({ afterUndo, afterRedo }).toEqual({ afterUndo: [`${outer}:live`, `${inner}:live`], afterRedo: [`${outer2}:live`, `${inner2}:live`] });
});

it('regression: a Role that may not delete in Media trashes a folder and the files in it by undoing its creation', async () => {
  const owner = await h.tenant('Owner of Harbor', 'Acme');
  const role = await h.roles.create(owner, { name: `Media without delete ${newId().slice(-6)}`, rights: { contacts: ['view', 'edit'], media: ['view', 'create', 'edit'] } });
  await h.roles.assign(owner, h.world.user('Kim').id, { roleId: role.id ?? '' });
  try {
    const kim = h.as('Kim', { subAccount: 'Acme' }).driver('rest');
    const made = await folder('Sam only');
    const ids = [(await upload(sam(), 'k1.png', LOGO, 'image/png', made)).id, (await upload(sam(), 'k2.png', LOGO, 'image/png', made)).id];
    const deleted = await kim.call('media.folders.delete', { id: made });
    const undone = await kim.call('activity-log.undo', { entryId: await entryOf(made, 'media.folders.create') });
    expect({ delete: deleted.ok ? 'ok' : deleted.error.code, undo: undone.ok ? 'ok' : undone.error.code, files: await places(ids) }).toEqual({
      delete: 'forbidden',
      undo: 'forbidden',
      files: [`${made}:live`, `${made}:live`],
    });
  } finally {
    await h.roles.unassign(await h.tenant('Owner of Harbor', 'Acme'), h.world.user('Kim').id);
  }
});

it('images as phones, cameras and design tools save them edit upright and in colour, and broken or oversized ones are refused as such', async () => {
  const red = (p: readonly number[]) => (p[0] ?? 0) > 200 && (p[2] ?? 0) < 60;
  const blue = (p: readonly number[]) => (p[2] ?? 0) > 200 && (p[0] ?? 0) < 60;
  const answers: Record<string, unknown> = {};
  const cases: [string, Buffer, string][] = [
    ['cmyk.jpg', F.CMYK_JPEG, 'image/jpeg'],
    ['deep.png', F.PNG_16_BIT, 'image/png'],
    ['p3.png', F.P3_PNG, 'image/png'],
    ['palette.png', F.PALETTE_PNG, 'image/png'],
    ['progressive.jpg', F.PROGRESSIVE_JPEG, 'image/jpeg'],
    ['turned.jpg', F.EXIF_6_JPEG, 'image/jpeg'],
    ['turned.png', F.EXIF_6_PNG, 'image/png'],
    ['animated.gif', F.ANIMATED_GIF, 'image/gif'],
    ['animated.webp', F.ANIMATED_WEBP, 'image/webp'],
    ['huge-header.png', F.pngWith(100_000, 100_000, deflateSync(Buffer.alloc(0))), 'image/png'],
    ['no-pixels.png', F.pngWith(6000, 6000, deflateSync(Buffer.alloc(0))), 'image/png'],
    ['cut.png', png(64, 64).subarray(0, 80), 'image/png'],
    ['cut.jpg', LOGO_JPEG.subarray(0, LOGO_JPEG.length - 40), 'image/jpeg'],
  ];
  for (const [name, bytes, type] of cases) {
    const file = await upload(sam(), name, bytes, type);
    const edited = await sam().call('media.images.edit', { id: file.id, operations: [{ op: 'rotate', degrees: 90 }], saveAs: 'new-file', name: `turned-${name}` });
    if (!edited.ok) {
      answers[name] = edited.error.code;
      continue;
    }
    const made = edited.data as File;
    const served = Buffer.from(await (await h.fetch(made.publicUrl, { method: 'GET', headers: {} })).arrayBuffer());
    const answer: Record<string, unknown> = { size: `${made.width}x${made.height}`, type: made.contentType };
    if (made.contentType === 'image/png') {
      const pixels = F.readPng(served);
      const first = pixels.pixel(0, 0);
      const last = pixels.pixel(pixels.width - 1, pixels.height - 1);
      answer["colours"] = red(first) && blue(last) ? "red first" : blue(first) && red(last) ? "red last" : `${first.join(",")} / ${last.join(",")}`;
    }
    if (made.contentType === 'image/gif') answer['frames'] = F.gifFrames(served);
    answers[name] = answer;
  }
  expect(answers).toEqual({
    'cmyk.jpg': { size: '2x4', type: 'image/jpeg' },
    'deep.png': { size: '2x4', type: 'image/png', colours: 'red first' },
    'p3.png': { size: '2x4', type: 'image/png', colours: 'red first' },
    'palette.png': { size: '2x4', type: 'image/png', colours: 'red first' },
    'progressive.jpg': { size: '2x4', type: 'image/jpeg' },
    'turned.jpg': { size: '4x2', type: 'image/jpeg' },
    'turned.png': { size: '4x2', type: 'image/png', colours: 'red last' },
    'animated.gif': { size: '2x4', type: 'image/gif', frames: 1 },
    'animated.webp': 'invalid_input',
    'huge-header.png': 'invalid_input',
    'no-pixels.png': 'invalid_input',
    'cut.png': 'invalid_input',
    'cut.jpg': 'invalid_input',
  });
});

it('a 12-megapixel photo edits in seconds, within a bounded amount of memory, while the server keeps answering', async () => {
  let seed = 12345;
  const rows: Buffer[] = [];
  for (let y = 0; y < 3000; y++) {
    const row = Buffer.alloc(1 + 4000 * 3);
    for (let i = 1; i < row.length; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      row[i] = (seed >> 16) & 0xc0;
    }
    rows.push(row);
  }
  const photo = await upload(sam(), 'noise-12mp.png', F.pngWith(4000, 3000, deflateSync(Buffer.concat(rows), { level: 1 })), 'image/png');
  const small = await upload(sam(), 'logo.jpg', LOGO_JPEG, 'image/jpeg');
  const jpeg = data<File>(await sam().call('media.images.edit', { id: small.id, operations: [{ op: 'resize', width: 4000, height: 3000 }], saveAs: 'new-file', name: 'photo-12mp.jpg' }), 'making a 12 MP JPEG');
  const steps = [
    { op: 'rotate', degrees: 90 },
    { op: 'adjust', brightness: 10, contrast: 5, saturation: -20 },
    { op: 'text', text: 'SALE 50%', x: 20, y: 20, size: 128, color: '#ff0000' },
    { op: 'crop', x: 0, y: 0, width: 2800, height: 3600 },
    { op: 'flip', axis: 'horizontal' },
  ];
  const results: Record<string, unknown> = {};
  for (const [name, id] of [['png', photo.id], ['jpeg', jpeg.id]] as const) {
    const start = process.memoryUsage().rss;
    let peak = start;
    let last = Date.now();
    let worst = 0;
    const ticker = setInterval(() => {
      worst = Math.max(worst, Date.now() - last);
      last = Date.now();
      peak = Math.max(peak, process.memoryUsage().rss);
    }, 5);
    const began = Date.now();
    const edited = await sam().call('media.images.edit', { id, operations: steps, saveAs: 'new-file', name: `edited-${name}` });
    const took = Date.now() - began;
    clearInterval(ticker);
    const made = data<File>(edited, `editing the ${name}`);
    results[name] = {
      size: `${made.width}x${made.height}`,
      within15s: took < 15_000 || took,
      within768MB: peak - start < 768 * 1024 * 1024 || `${Math.round((peak - start) / 1e6)} MB`,
      answering: worst < 300 || `${worst} ms`,
    };
  }
  const bound = { size: '2800x3600', within15s: true, within768MB: true, answering: true };
  expect(results).toEqual({ png: bound, jpeg: bound });
}, 180_000);

it("an assistant's undo that trashes more than 20 files waits for a person: a new folder holding them deeper down, a restore, and a redo of a folder delete", async () => {
  const many = async (n: number, folderId?: string) => {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) ids.push((await upload(sam(), `many-${i}.png`, LOGO, 'image/png', folderId)).id);
    return ids;
  };
  const code = (outcome: Outcome) => (outcome.ok ? 'ok' : outcome.error.code);
  const trashed = async (ids: readonly string[]) => (await places(ids)).filter((p) => p.endsWith(':trash')).length;
  const outer = await folder('Deep outer');
  const nested = await many(25, await folder('Deep inner', outer));
  const nestedUndo = code(await assistant().call('activity-log.undo', { entryId: await entryOf(outer, 'media.folders.create') }));
  const loose = await many(25);
  data(await sam().call('media.files.delete', { ids: loose }), 'deleting 25');
  data(await sam().call('media.files.restore', { ids: loose }), 'restoring 25');
  const restoreUndo = code(await assistant().call('activity-log.undo', { entryId: await entryOf(loose[0] ?? '', 'media.files.restore') }));
  const box = await folder('Redo box');
  const boxed = await many(25, box);
  data(await sam().call('media.folders.delete', { id: box }), 'deleting the folder');
  const personUndo = data<{ entryId: string }>(await sam().call('activity-log.undo', { entryId: await entryOf(box, 'media.folders.delete') }), 'undoing the delete');
  const redo = code(await assistant().call('activity-log.undo', { entryId: personUndo.entryId }));
  expect({ nestedUndo, restoreUndo, redo, trashed: (await trashed(nested)) + (await trashed(loose)) + (await trashed(boxed)) }).toEqual({
    nestedUndo: 'approval_required',
    restoreUndo: 'approval_required',
    redo: 'approval_required',
    trashed: 0,
  });
}, 180_000);

it("another Sub-account cannot undo the creation of a folder, and a Role without Media cannot", async () => {
  const made = await folder('Acme only');
  const inside = (await upload(sam(), 'inside.png', LOGO, 'image/png', made)).id;
  const entryId = await entryOf(made, 'media.folders.create');
  const birch = await h.as('Birch Admin', { subAccount: 'Birch' }).driver('rest').call('activity-log.undo', { entryId });
  const owner = await h.tenant('Owner of Harbor', 'Acme');
  const role = await h.roles.create(owner, { name: `Contacts only ${newId().slice(-6)}`, rights: { contacts: ['view', 'edit'] } });
  await h.roles.assign(owner, h.world.user('Kim').id, { roleId: role.id ?? '' });
  let kim: Outcome;
  try {
    kim = await h.as('Kim', { subAccount: 'Acme' }).driver('rest').call('activity-log.undo', { entryId });
  } finally {
    await h.roles.unassign(await h.tenant('Owner of Harbor', 'Acme'), h.world.user('Kim').id);
  }
  expect({ birch: birch.ok ? 'ok' : birch.error.code, kim: kim.ok ? 'ok' : kim.error.code, file: await places([inside]) }).toEqual({ birch: 'not_found', kim: 'forbidden', file: [`${made}:live`] });
});


it("another Sub-account's files and folders are not found, by every write", async () => {
  const birch = h.as('Birch Admin', { subAccount: 'Birch' }).driver('rest');
  const theirFolder = data<{ id: string }>(await birch.call('media.folders.create', { name: 'Birch only' }), 'their folder');
  const theirs = await upload(birch, 'theirs.png', LOGO, 'image/png');
  const mine = await upload(sam(), 'mine.png', LOGO, 'image/png');
  const calls: [string, unknown][] = [
    ['media.files.move', { ids: [mine.id], folderId: theirFolder.id }],
    ['media.folders.create', { name: 'x', parentId: theirFolder.id }],
    ['media.files.list', { folderId: theirFolder.id }],
    ['media.files.rename', { id: theirs.id, name: 'pwned.png' }],
    ['media.files.delete', { ids: [mine.id, theirs.id] }],
    ['media.files.restore', { ids: [theirs.id] }],
    ['media.files.versions.restore', { id: theirs.id, version: 1 }],
    ['media.folders.delete', { id: theirFolder.id }],
    ['media.images.edit', { id: theirs.id, operations: [{ op: 'rotate', degrees: 90 }], saveAs: 'new-file', name: 'copy.png' }],
  ];
  for (const [tool, input] of calls) {
    const outcome = await sam().call(tool, input);
    expect(outcome.ok ? 'ok' : outcome.error.code, tool).toBe('not_found');
  }
  expect(data<File>(await birch.call('media.files.get', { id: theirs.id }), 'their file').name).toBe('theirs.png');
  expect(data<File>(await sam().call('media.files.get', { id: mine.id }), 'my file').deletedAt).toBeNull();
});

it('the public address follows renames, moves, versions, undo and the trash, and ends at a purge', async () => {
  const serves = async (url: string) => {
    const response = await h.fetch(url, { method: 'GET', headers: {} });
    return response.status === 200 ? pngSize(Buffer.from(await response.arrayBuffer())) : response.status;
  };
  const file = await upload(sam(), 'address.png', LOGO, 'image/png');
  const folder = data<{ id: string }>(await sam().call('media.folders.create', { name: 'Addresses' }), 'a folder');
  data(await sam().call('media.files.rename', { id: file.id, name: 'renamed.png' }), 'renaming');
  data(await sam().call('media.files.move', { ids: [file.id], folderId: folder.id }), 'moving');
  expect(await serves(file.publicUrl)).toEqual({ width: 4, height: 2 });
  data(await sam().call('media.images.edit', { id: file.id, operations: [{ op: 'rotate', degrees: 90 }], saveAs: 'version' }), 'rotating');
  expect(await serves(file.publicUrl)).toEqual({ width: 2, height: 4 });
  data(await sam().call('media.files.versions.restore', { id: file.id, version: 1 }), 'restoring version 1');
  expect(await serves(file.publicUrl)).toEqual({ width: 4, height: 2 });
  data(await sam().call('media.folders.delete', { id: folder.id }), 'deleting the folder');
  expect(await serves(file.publicUrl)).toBe(404);
  expect(data<{ files: File[] }>(await sam().call('media.files.restore', { ids: [file.id] }), 'restoring').files[0]?.folderId).toBeNull();
  expect(await serves(file.publicUrl)).toEqual({ width: 4, height: 2 });
  data(await sam().call('media.files.delete', { ids: [file.id] }), 'deleting');
  data(await sam().call('media.trash.empty', {}), 'emptying the trash');
  expect(await serves(file.publicUrl)).toBe(404);
});

it('a file restores until its 30 days are up, a restore starts the count again, and then it is gone', async () => {
  const DAY = 86_400_000;
  const file = await upload(sam(), 'thirty.png', LOGO, 'image/png');
  data(await sam().call('media.files.delete', { ids: [file.id] }), 'deleting');
  await h.engine?.advance(29 * DAY + 23 * 3_600_000);
  data(await sam().call('media.files.restore', { ids: [file.id] }), 'restoring on day 29');
  data(await sam().call('media.files.delete', { ids: [file.id] }), 'deleting again');
  await h.engine?.advance(29 * DAY);
  data(await sam().call('media.files.restore', { ids: [file.id] }), 'restoring 29 days after the second delete');
  data(await sam().call('media.files.delete', { ids: [file.id] }), 'deleting a third time');
  await h.engine?.advance(30 * DAY + 60_000);
  const late = await sam().call('media.files.restore', { ids: [file.id] });
  expect(late.ok ? 'ok' : late.error.code).toBe('not_found');
});

it('big and odd files: 25 MB exactly, a 30 MB video over each surface, names with paths and new lines, and HTML named .txt downloads', async () => {
  const exact = Buffer.alloc(25 * 1024 * 1024, 0x20);
  LOGO.copy(exact, 0);
  expect((await upload(sam(), 'exact.png', exact, 'image/png')).width).toBe(4);
  const video = Buffer.alloc(30 * 1024 * 1024, 0);
  Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(4), Buffer.from('mp42isom')]).copy(video, 0);
  for (const d of [...h.as('Sam', { subAccount: 'Acme' }).drivers, assistant()]) await upload(d, 'big.mp4', video, 'video/mp4');
  for (const name of ['../../etc/passwd.png', 'a\nb.png', 'café 😀.png']) await upload(sam(), name, LOGO, 'image/png');
  const html = await upload(sam(), 'notes.txt', Buffer.from('<!doctype html><script>alert(1)</script>'), 'text/plain');
  const response = await h.fetch(html.publicUrl, { method: 'GET', headers: {} });
  expect(response.headers.get('content-disposition') ?? '').toMatch(/^attachment/);
});

it('a link opens until it expires by the composed clock, and a new one opens again', async () => {
  const file = await upload(sam(), 'expiring.png', LOGO, 'image/png');
  const link = async () => data<{ link: { url: string } }>(await sam().call('media.files.get', { id: file.id }), 'reading the file').link.url;
  const status = async (url: string) => (await h.fetch(url, { method: 'GET', headers: {} })).status;
  const first = await link();
  expect(await status(first)).toBe(200);
  await h.engine?.advance(5 * 60_000);
  expect(await status(first)).toBe(200);
  await h.engine?.advance(7 * 60_000);
  expect(await status(first)).toBe(404);
  expect(await status(await link())).toBe(200);
});

it('an assistant waits for a person to delete a folder whose 25 files sit in a folder inside it, and to empty the trash', async () => {
  const outer = data<{ id: string }>(await sam().call('media.folders.create', { name: 'Outer' }), 'the outer folder');
  const inner = data<{ id: string }>(await sam().call('media.folders.create', { name: 'Inner', parentId: outer.id }), 'the inner folder');
  const files: File[] = [];
  for (let i = 0; i < 25; i++) files.push(await upload(sam(), `deep-${i}.png`, LOGO, 'image/png', inner.id));
  const outcome = await assistant().call('media.folders.delete', { id: outer.id });
  expect(outcome.ok ? 'ok' : outcome.error.code).toBe('approval_required');
  expect(data<File>(await sam().call('media.files.get', { id: files[0]?.id }), 'a file').deletedAt).toBeNull();
  const empty = await assistant().call('media.trash.empty', {});
  expect(empty.ok ? 'ok' : empty.error.code).toBe('approval_required');
});
