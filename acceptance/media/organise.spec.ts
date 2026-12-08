// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ACTIONS, lacking } from '../_support/platform.ts';
import { BIRCH_ADMIN, call, done, forbidden, fresh, loggedBy, mentions, oneEntryFor, refused, rest, undoLast, withRole } from '../_support/crm.ts';
import { M, MP3, MP4, PAGE_TOOLS, PDF_BYTES, inFolder, library, onAcmeHome, pageShows, upload } from './helpers.ts';

const VIEW_ONLY_MEDIA = lacking('media', ACTIONS.filter((a) => a !== 'view'));

export const uses: BindingFile['uses'] = {
  'media.library.organise.ac1': ['media.files.upload', 'media.files.list'],
  'media.library.organise.ac2': ['media.files.upload'],
  'media.library.organise.ac3': ['media.files.upload', 'media.folders.create', 'media.files.rename', 'media.files.move', 'media.files.get', ...PAGE_TOOLS],
  'media.library.organise.ac4': ['media.files.upload', 'media.files.list'],
  'media.library.organise.ac5': ['media.files.upload', 'media.files.get', 'media.folders.delete'],
  'media.library.organise.ac6': ['media.files.upload', 'media.files.list'],
  'media.library.organise.ac7': ['media.files.upload', 'media.files.list', 'activity-log.undo'],
};


async function threeLogos(h: Parameters<typeof rest>[0], expect: Parameters<typeof upload>[0], folderId?: string) {
  const owner = rest(h, 'Owner of Harbor');
  return [
    await upload(expect, owner, 'logo-dark.png', undefined, undefined, folderId),
    await upload(expect, owner, 'logo-light.png', undefined, undefined, folderId),
    await upload(expect, owner, 'logo-mark.png', undefined, undefined, folderId),
  ];
}

export default {
  'media.library.organise.ac3': async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    const logo = await upload(expect, sam, 'logo.png');
    const page = await onAcmeHome(h, expect, logo);
    await pageShows(h, expect, page, logo, { width: 4, height: 2 }, "'Acme home' before");
    const folder = await done(expect, sam, M.FolderCreate, { name: fresh('Logos') }, 'creating Logos');
    await done(expect, sam, M.MediaRename, { id: logo.id, name: 'acme-logo.png' }, "renaming it 'acme-logo.png'");
    await done(expect, sam, M.MediaMove, { ids: [logo.id], folderId: folder.id }, 'moving it into Logos');
    const now = await done(expect, sam, M.MediaGet, { id: logo.id }, 'reading the file');
    expect.equal([now.name, now.folderId], ['acme-logo.png', folder.id], "it is 'acme-logo.png' in Logos");
    await pageShows(h, expect, page, logo, { width: 4, height: 2 }, 'the page still shows the logo');
  },
  'media.library.organise.ac1': async ({ h, expect }) => {
    const logos = await threeLogos(h, expect);
    const ids = logos.map((f) => f.id);
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const folder = await done(expect, d, M.FolderCreate, { name: fresh('Logos') }, `creating Logos over ${d.surface}`);
      await done(expect, d, M.MediaMove, { ids, folderId: folder.id }, `moving the three logos into it over ${d.surface}`);
      const listed = (await inFolder(h, expect, folder.id, 'Sam')).map((f) => f.id).sort();
      expect.equal(listed, [...ids].sort(), `the folder lists the three images over ${d.surface}`);
      const entry = await oneEntryFor(h, expect, ids, 'the move');
      expect.equal({ kind: entry?.principalKind, id: entry?.principalId }, { kind: 'user', id: h.world.user('Sam').id }, 'the entry names Sam');
    }
    const sam = rest(h, 'Sam');
    const logosFolder = await done(expect, sam, M.FolderCreate, { name: fresh('Brand logos') }, 'creating Brand logos');
    const dark = await done(expect, sam, M.FolderCreate, { name: 'Dark', parentId: logosFolder.id }, 'creating Logos/Dark');
    expect.equal(dark.parentId, logosFolder.id, 'Dark sits inside Logos');
    const page = await done(expect, sam, M.MediaList, { folderId: logosFolder.id }, 'opening Logos');
    expect.ok(page.folders.some((f) => f.id === dark.id), 'Logos lists Dark');
    await done(expect, sam, M.MediaMove, { ids: [ids[0] ?? ''], folderId: dark.id }, 'moving one logo into Dark');
    await loggedBy(h, expect, ids[0] ?? '', 'Sam', 'the move into Dark');
    const found = await done(expect, sam, M.MediaSearch, { folderId: logosFolder.id, query: 'logo-dark' }, 'searching Logos and what it holds');
    expect.ok(found.files.some((f) => f.id === ids[0]), 'a search of Logos finds the logo inside Dark');
  },
  'media.library.organise.ac2': async ({ h, expect }) => {
    const owner = rest(h, 'Owner of Harbor');
    const image = await upload(expect, owner, 'team.png');
    const videos = [await upload(expect, owner, 'intro.mp4', MP4, 'video/mp4'), await upload(expect, owner, 'tour.mp4', MP4, 'video/mp4')];
    const audio = await upload(expect, owner, 'jingle.mp3', MP3, 'audio/mpeg');
    const doc = await upload(expect, owner, 'brochure.pdf', PDF_BYTES, 'application/pdf');
    expect.equal(videos.map((v) => v.kind), ['video', 'video'], 'the videos are read as video');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const page = await done(expect, d, M.MediaSearch, { kind: 'video', limit: 200 }, `filtering by video over ${d.surface}`);
      expect.ok(page.files.every((f) => f.kind === 'video'), `only videos are listed over ${d.surface}`);
      const ids = page.files.map((f) => f.id);
      expect.ok(videos.every((v) => ids.includes(v.id)), 'both videos are listed');
      expect.ok(![image.id, audio.id, doc.id].some((id) => ids.includes(id)), 'and not the image, audio or document');
    }
    const byName = await done(expect, rest(h, 'Sam'), M.MediaSearch, { query: 'TOUR' }, 'searching by name');
    expect.equal(byName.files.map((f) => f.id), [videos[1]?.id], 'a name search finds tour.mp4, whatever the case');
  },
  'media.library.organise.ac4': async ({ h, expect }) => {
    const logo = await upload(expect, rest(h, 'Owner of Harbor'), 'logo.png');
    const logos = await done(expect, rest(h, 'Owner of Harbor'), M.FolderCreate, { name: fresh('Logos') }, 'creating Logos');
    await withRole(h, 'Kim', VIEW_ONLY_MEDIA, async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, M.MediaMove, { ids: [logo.id], folderId: logos.id }), `moving logo.png over ${d.surface}`);
        forbidden(expect, await call(d, M.MediaRename, { id: logo.id, name: 'acme-logo.png' }), `renaming logo.png over ${d.surface}`);
      }
    });
    const after = (await library(h, expect)).find((f) => f.id === logo.id);
    expect.equal([after?.folderId, after?.name], [null, 'logo.png'], 'nothing moves or is renamed');
  },
  'media.library.organise.ac5': async ({ h, expect }) => {
    const owner = rest(h, 'Owner of Harbor');
    const logo = await upload(expect, owner, 'logo.png');
    const old = await done(expect, owner, M.FolderCreate, { name: fresh('Old') }, 'creating Old');
    await done(expect, owner, M.FolderDelete, { id: old.id }, 'deleting Old');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const message = refused(expect, await call(d, M.MediaMove, { ids: [logo.id], folderId: old.id }), 'not_found', `moving logo.png into Old over ${d.surface}`);
      mentions(expect, message, ['folder', 'not found'], 'the error says the folder is not found');
    }
    expect.equal((await done(expect, rest(h, 'Sam'), M.MediaGet, { id: logo.id }, 'reading logo.png')).folderId, null, 'nothing moves');
  },
  'media.library.organise.ac6': async ({ h, expect }) => {
    const acme = await upload(expect, rest(h, 'Sam'), 'acme-picker.png');
    const birch = await upload(expect, rest(h, BIRCH_ADMIN, 'Birch'), 'birch-picker.png');
    const all = await library(h, expect, { who: 'Sam' });
    expect.ok(all.some((f) => f.id === acme.id), "the picker shows Acme's image");
    expect.ok(!all.some((f) => f.id === birch.id), "and none of Birch's");
    const top = await done(expect, rest(h, 'Sam'), M.MediaList, { limit: 200 }, 'opening the picker at the top level');
    expect.ok(!top.files.some((f) => f.id === birch.id), "the top level shows none of Birch's files");
    const searched = await done(expect, rest(h, 'Sam'), M.MediaSearch, { query: 'birch-picker' }, "searching the picker for Birch's file");
    expect.equal(searched.files, [], "a search finds none of Birch's files");
  },
  'media.library.organise.ac7': async ({ h, expect }) => {
    const owner = rest(h, 'Owner of Harbor');
    const inbox = await done(expect, owner, M.FolderCreate, { name: fresh('Inbox') }, 'creating Inbox');
    const logos = await threeLogos(h, expect, inbox.id);
    const ids = logos.map((f) => f.id);
    const sam = rest(h, 'Sam');
    const target = await done(expect, sam, M.FolderCreate, { name: fresh('Logos') }, 'creating Logos');
    await done(expect, sam, M.MediaMove, { ids, folderId: target.id }, 'moving the three into Logos');
    await undoLast(h, expect, sam, ids[0] ?? '', 'undoing the move');
    const back = (await inFolder(h, expect, inbox.id)).map((f) => f.id).sort();
    expect.equal(back, [...ids].sort(), 'the three images are back in Inbox');
    expect.equal(await inFolder(h, expect, target.id), [], 'and Logos is empty');
  },
} satisfies Bindings;
