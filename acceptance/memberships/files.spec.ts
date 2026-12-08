// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as R from '../contracts/records.ts';
import {
  ADMIN, BIRCH_ADMIN, KIM, M, MISSING, USER, asKim, asMissing, call, done, forbidden, lackingIn, loggedBy, mailsTo, member, mentions, openPortal, refused, rest, settle, undo, type SignedIn,
} from '../_support/memberships.ts';

const BASE = [
  'memberships.portal.update', 'memberships.portal.publish', 'memberships.portal.get', 'memberships.members.invite', 'memberships.auth.sign-in', 'memberships.links.send', 'conversations.send',
  'records.files.folders.create', 'records.files.upload', 'records.files.list', 'memberships.portal.files.list', 'memberships.portal.files.link',
];

export const uses: BindingFile['uses'] = {
  'memberships.portal.files.ac1': [...BASE, 'memberships.portal.files.share'],
  'memberships.portal.files.ac2': [...BASE, 'memberships.portal.files.share'],
  'memberships.portal.files.ac4': [...BASE, 'memberships.portal.files.upload'],
  'memberships.portal.files.ac5': [...BASE, 'memberships.portal.files.share'],
  'memberships.portal.files.ac6': [...BASE, 'memberships.portal.files.share', 'activity-log.undo'],
  'memberships.portal.files.ac7': [...BASE, 'memberships.portal.files.share'],
};

export const pending: BindingFile['pending'] = {
  'memberships.portal.files.ac3': 'needs the member app on a phone (memberships.app.neutral), and the harness drives no mobile app',
};

const PDF = Buffer.from('%PDF-1.4\n% a lease\n').toString('base64');

async function withContracts(h: Harness, expect: Expect, name = 'Ada Lovelace') {
  const m = await member(h, expect, name);
  const folder = await done(expect, rest(h, USER), R.FileFolderCreate, { recordId: m.contact.id, name: 'Contracts' }, `${name}'s Contracts folder`);
  const lease = await done(expect, rest(h, USER), R.FileUpload, { recordId: m.contact.id, name: 'Lease.pdf', contentType: 'application/pdf', contentBase64: PDF, folderId: folder.id }, "'Lease.pdf' in it");
  return { m, folder, lease };
}

const filesOf = async (expect: Expect, m: SignedIn, what = 'listing her portal files') => (await done(expect, m.d, M.PortalFilesList, {}, what)).files;
const fetched = async (h: Harness, url: string) => (await h.fetch(url, { method: 'GET', headers: {} })).status;

export default {
  'memberships.portal.files.ac1': async ({ h, expect }) => {
    const { m: ada, folder } = await withContracts(h, expect);
    const mark = h.fakes.email.sent.length;
    const out = await done(expect, rest(h, USER), M.PortalFilesShare, { contactId: ada.contact.id, folderIds: [folder.id] }, "sharing the Contracts folder with Ada's portal");
    expect.equal(out.shared.map((s) => [s.kind, s.id]), [['folder', folder.id]], 'the folder is shared');
    const files = await filesOf(expect, ada);
    expect.ok(files.some((f) => f.name === 'Lease.pdf'), "Ada sees 'Lease.pdf' in her portal files");
    await settle(h);
    expect.equal(mailsTo(h, ada.contact.email ?? '', mark).length, 1, 'one email tells her a file was shared');
    const shares = (await done(expect, rest(h, USER), M.PortalFilesList, { contactId: ada.contact.id }, "Sam reading Ada's portal files")).shares;
    const share = shares.find((s) => s.targetId === folder.id);
    expect.ok(share !== undefined, 'the share is listed');
    await loggedBy(h, expect, share?.id ?? MISSING, USER, 'the share');
  },
  'memberships.portal.files.ac2': async ({ h, expect }) => {
    const { m: ada, folder } = await withContracts(h, expect);
    await asKim(h, lackingIn('contacts', 'edit'), async (kim) => forbidden(expect, await call(kim, M.PortalFilesShare, { contactId: ada.contact.id, folderIds: [folder.id] }), "Kim sharing the Contracts folder with Ada's portal"));
    expect.equal(await filesOf(expect, ada), [], 'Ada sees nothing new');
  },
  'memberships.portal.files.ac4': async ({ h, expect }) => {
    const ada = await member(h, expect);
    const folder = await done(expect, rest(h, USER), R.FileFolderCreate, { recordId: ada.contact.id, name: 'Uploads' }, "Ada's Uploads folder");
    await done(expect, rest(h, ADMIN), M.PortalUpdate, { uploads: { folderId: folder.id, limitMb: 1 } }, 'letting Members upload to Uploads, up to 1 MB');
    await done(expect, rest(h, ADMIN), M.PortalPublish, {}, 'publishing the portal');
    const big = Buffer.alloc(1024 * 1024 + 4096, 37).toString('base64');
    const message = refused(expect, await call(ada.d, M.PortalFilesUpload, { name: 'Scan.pdf', contentType: 'application/pdf', contentBase64: big }), 'invalid_input', 'Ada uploading a file past the limit', 'contentBase64');
    mentions(expect, message, ['1 MB'], 'the refusal names the limit');
    const stored = await done(expect, rest(h, USER), R.FileList, { recordId: ada.contact.id }, "listing Ada's Contact files");
    expect.ok(!stored.files.some((f) => f.name === 'Scan.pdf'), 'nothing is stored');
  },
  'memberships.portal.files.ac5': async ({ h, expect }) => {
    await openPortal(h, expect, { files: true });
    const ada = await member(h, expect, 'Ada Lovelace', { open: false });
    const { m: bob, folder } = await withContracts(h, expect, 'Bob');
    await done(expect, rest(h, USER), M.PortalFilesShare, { contactId: bob.contact.id, folderIds: [folder.id] }, "sharing Bob's Contracts folder with his portal");
    const his = (await filesOf(expect, bob, 'Bob listing his portal files')).find((f) => f.name === 'Lease.pdf');
    expect.ok(his !== undefined, "Bob has 'Lease.pdf'");
    for (const id of [his?.id ?? MISSING, his?.sourceFileId ?? MISSING]) {
      asMissing(expect, await call(ada.d, M.PortalFilesLink, { fileId: id }), await call(ada.d, M.PortalFilesLink, { fileId: MISSING }), "Ada asking for a link to Bob's file");
    }
    const link = await done(expect, bob.d, M.PortalFilesLink, { fileId: his?.id ?? MISSING }, 'Bob opening his file');
    expect.ok(new Date(link.expiresAt).getTime() - h.clock.now() <= 60 * 60_000, 'his link lasts a short time');
    expect.equal(await fetched(h, link.url), 200, 'it opens while it lasts');
    await h.clock.advance(new Date(link.expiresAt).getTime() - h.clock.now() + 60_000);
    expect.ok((await fetched(h, link.url)) !== 200, 'and opens nothing once it lapses');
  },
  'memberships.portal.files.ac6': async ({ h, expect }) => {
    const { m: ada, folder } = await withContracts(h, expect);
    await done(expect, rest(h, USER), M.PortalFilesShare, { contactId: ada.contact.id, folderIds: [folder.id] }, "sharing the Contracts folder with Ada's portal");
    const lease = (await filesOf(expect, ada)).find((f) => f.name === 'Lease.pdf');
    const link = await done(expect, ada.d, M.PortalFilesLink, { fileId: lease?.id ?? MISSING }, 'Ada opening the lease');
    expect.equal(await fetched(h, link.url), 200, 'her link works');
    const shares = (await done(expect, rest(h, USER), M.PortalFilesList, { contactId: ada.contact.id }, "Sam reading Ada's portal files")).shares;
    await undo(h, expect, shares.find((x) => x.targetId === folder.id)?.id ?? MISSING);
    expect.equal(await filesOf(expect, ada, 'listing her portal files after the undo'), [], "the folder leaves Ada's portal at once");
    expect.ok((await fetched(h, link.url)) !== 200, 'and the link she already had stops working');
  },
  'memberships.portal.files.ac7': async ({ h, expect }) => {
    const { m: ada, folder } = await withContracts(h, expect);
    await done(expect, rest(h, USER), M.PortalFilesShare, { contactId: ada.contact.id, folderIds: [folder.id] }, "sharing the Contracts folder with Ada's portal");
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    asMissing(expect, await call(birch, M.PortalFilesList, { contactId: ada.contact.id }), await call(birch, M.PortalFilesList, { contactId: MISSING }), "Birch's Admin listing Ada's portal files by her Member id");
  },
} satisfies Bindings;

void KIM;
