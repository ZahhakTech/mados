// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as E from '../contracts/email.ts';
import { lacking, listedForApproval } from '../_support/platform.ts';
import { call, done, forbidden, fresh, loggedBy, rest, withRole } from '../_support/crm.ts';
import { LOGO, M, daysPass, fetchBytes, get, library, upload } from './helpers.ts';

const DAY = 24 * 3_600_000;

export const uses: BindingFile['uses'] = {
  'media.file.delete.ac1': ['media.files.upload', 'media.files.list', 'media.files.search'],
  'media.file.delete.ac2': ['media.files.upload', 'media.files.get', 'email-templates.create'],
  'media.file.delete.ac3': ['media.files.upload', 'media.files.get'],
  'media.file.delete.ac4': ['media.files.upload', 'media.files.get', 'media.files.list'],
  'media.file.delete.ac5': ['media.files.upload', 'media.files.get', 'media.folders.create', 'email-templates.create'],
  'media.file.delete.ac6': ['media.files.upload', 'media.files.search', 'approvals.list'],
  'media.file.delete.ac7': ['media.files.upload', 'media.files.get', 'media.files.list'],
};

async function templateUsing(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], name: string, file: { publicUrl: string }) {
  return done(
    expect,
    rest(h, 'Owner of Harbor'),
    E.TemplateCreate,
    { name, subject: 'Welcome to Acme', document: [{ type: 'image', props: { src: file.publicUrl, width: 4, height: 2, alt: 'Acme' } }] },
    `the email template ${name}`,
  );
}

export default {
  'media.file.delete.ac1': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const banner = await upload(expect, rest(h, 'Owner of Harbor'), 'old-banner.png');
      const before = Date.now();
      const deleted = await done(expect, d, M.MediaDelete, { ids: [banner.id] }, `deleting old-banner.png over ${d.surface}`);
      expect.equal(deleted.files.map((f) => f.id), [banner.id], 'it answers with the deleted file');
      expect.ok(!(await library(h, expect)).some((f) => f.id === banner.id), 'it leaves the library');
      const trashed = (await library(h, expect, { trash: true })).find((f) => f.id === banner.id);
      expect.ok(trashed !== undefined, `it shows in the trash over ${d.surface}`);
      const purge = Date.parse(trashed?.purgeAt ?? '') - before;
      expect.ok(Math.abs(purge - 30 * DAY) < DAY, `with its purge date 30 days on (${trashed?.purgeAt ?? 'none'})`);
      await loggedBy(h, expect, banner.id, 'Sam', 'the delete');
    }
  },
  'media.file.delete.ac2': async ({ h, expect }) => {
    const logo = await upload(expect, rest(h, 'Owner of Harbor'), 'logo.png');
    const welcome = await templateUsing(h, expect, 'Welcome', logo);
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const detail = await done(expect, d, M.MediaGet, { id: logo.id }, `starting to delete logo.png over ${d.surface}`);
      expect.ok(
        detail.usedIn.some((u) => u.kind === 'email-template' && u.id === welcome.id && u.name === 'Welcome'),
        `the confirmation names Welcome: ${JSON.stringify(detail.usedIn)}`,
      );
    }
    expect.equal((await get(h, expect, logo.id)).deletedAt, null, 'nothing is deleted');
  },
  'media.file.delete.ac3': async ({ h, expect }) => {
    const banner = await upload(expect, rest(h, 'Owner of Harbor'), 'old-banner.png');
    await withRole(h, 'Kim', lacking('media', ['delete']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, M.MediaDelete, { ids: [banner.id] }), `deleting over ${d.surface}`);
    });
    expect.equal((await get(h, expect, banner.id)).deletedAt, null, 'the file stays');
  },
  'media.file.delete.ac4': async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    const banner = await upload(expect, sam, 'old-banner.png');
    await done(expect, sam, M.MediaDelete, { ids: [banner.id] }, 'deleting old-banner.png');
    const first = await get(h, expect, banner.id);
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      await done(expect, d, M.MediaDelete, { ids: [banner.id] }, `deleting it again over ${d.surface}`);
    }
    const after = await get(h, expect, banner.id);
    expect.equal([after.deletedAt, after.purgeAt], [first.deletedAt, first.purgeAt], 'nothing changes: the same delete and purge dates');
  },
  'media.file.delete.ac5': async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    const logos = await done(expect, sam, M.FolderCreate, { name: fresh('Logos') }, 'creating Logos');
    const logo = await upload(expect, sam, 'logo.png', LOGO, 'image/png', logos.id);
    await templateUsing(h, expect, fresh('Welcome'), logo);
    await done(expect, sam, M.MediaDelete, { ids: [logo.id] }, 'deleting logo.png');
    await daysPass(h, 10);
    expect.equal((await fetchBytes(h, logo.publicUrl)).response.status, 404, 'while in the trash, what uses it shows it missing');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const restored = await done(expect, d, M.MediaRestore, { ids: [logo.id] }, `restoring logo.png over ${d.surface}`);
      expect.equal([restored.files[0]?.folderId, restored.files[0]?.deletedAt], [logos.id, null], `it is back in Logos over ${d.surface}`);
      await loggedBy(h, expect, logo.id, 'Sam', 'the restore');
      const { response, bytes } = await fetchBytes(h, logo.publicUrl);
      expect.equal([response.status, bytes.toString('base64')], [200, LOGO.toString('base64')], 'it opens again where it is used');
      await done(expect, sam, M.MediaDelete, { ids: [logo.id] }, 'deleting it again for the next surface');
    }
  },
  'media.file.delete.ac6': async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    const tag = fresh('bulk').replace(/\s+/g, '-');
    const images = [];
    for (let i = 0; i < 30; i++) images.push(await upload(expect, sam, `${tag}-${i}.png`));
    const ids = images.slice(0, 21).map((f) => f.id);
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const outcome = await call(assistant, M.MediaDelete, { ids });
    expect.refused(outcome, 'approval_required', 'the assistant deleting 21 images in one call');
    const approvalId = outcome.ok ? undefined : outcome.error.approval?.id;
    if (!approvalId) throw new Error(`no approval id in ${JSON.stringify(outcome)}`);
    await listedForApproval(h, expect, approvalId);
    const live = new Set((await library(h, expect)).map((f) => f.id));
    expect.ok(ids.every((id) => live.has(id)), 'all 21 stay until someone approves');
  },
  'media.file.delete.ac7': async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    const banner = await upload(expect, sam, 'old-banner.png');
    await done(expect, sam, M.MediaDelete, { ids: [banner.id] }, 'deleting old-banner.png');
    await daysPass(h, 31);
    expect.ok(!(await library(h, expect, { trash: true })).some((f) => f.id === banner.id), 'it is gone from the trash');
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      expect.refused(await call(d, M.MediaRestore, { ids: [banner.id] }), 'not_found', `restoring it over ${d.surface}`);
    }
    expect.refused(await call(sam, M.MediaGet, { id: banner.id }), 'not_found', 'and it cannot be read');
  },
} satisfies Bindings;
