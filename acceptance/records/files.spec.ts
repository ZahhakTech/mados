// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  BIRCH_ADMIN, HTML, PDF, R, SVG, VIEW_ONLY, ada, call, checkLink, done, downloads, forbidden, mentions, northwind, open, passTo, project, refused, rest, tooBig, undoLast, userId,
  withRole,
} from '../_support/crm.ts';

function upload(expect: Expect, d: Driver, recordId: string, name = 'brief.pdf', contentType = 'application/pdf', contentBase64 = PDF) {
  return done(expect, d, R.FileUpload, { recordId, name, contentType, contentBase64 }, `uploading ${name}`);
}

async function filesCard(h: Harness, recordId: string) {
  const browser = await h.browser();
  const page = await browser.page({ as: 'Sam', subAccount: 'Acme' });
  await page.goto(browser.path('Acme', `contacts/${recordId}`));
  const documents = page.getByTestId('contact-tab-documents');
  await documents.waitFor({ state: 'visible', timeout: 20_000 });
  await documents.click();
  const card = page.getByTestId('files-card');
  await card.waitFor({ state: 'visible', timeout: 20_000 });
  return { page, card, folder: (name: string) => card.locator(`[data-testid="files-folder"][data-name="${name}"]`), file: (name: string) => card.locator(`[data-testid="files-file"][data-name="${name}"]`) };
}

async function listed(h: Harness, expect: Expect, recordId: string) {
  return done(expect, rest(h, 'Sam'), R.FileList, { recordId }, "listing Ada's files");
}

export const uses: BindingFile['uses'] = {
  'records.file.upload.ac1': ['records.files.list', 'contacts.create'],
  'records.file.upload.ac3': ['records.files.list', 'contacts.create'],
  'records.file.upload.ac6': ['records.files.list', 'activity-log.undo', 'contacts.create'],
  'records.file.folders.ac1': ['records.files.upload', 'records.files.list', 'contacts.create'],
  'records.file.folders.ac2': ['records.files.upload', 'contacts.create'],
  'records.file.folders.ac4': ['records.files.upload', 'records.files.list', 'contacts.create'],
  'records.file.upload.ac4': ['contacts.create'],
  'records.file.upload.ac5': ['contacts.create'],
  'records.file.folders.ac3': ['contacts.create'],
  'records.file.upload.ac2': ['contacts.create'],
  'records.file.upload.ac7': ['companies.create'],
  'records.file.upload.ac8': ['records.files.list', 'projects.create'],
};

export default {
  'records.file.upload.ac1': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const a = await ada(h, expect);
      const file = await upload(expect, d, a.id);
      expect.ok((await listed(h, expect, a.id)).files.some((f) => f.id === file.id), "the PDF is listed in Ada's files");
      const response = await checkLink(h, expect, await done(expect, d, R.FileLink, { fileId: file.id }, `opening it over ${d.surface}`), 'the PDF');
      expect.equal(Buffer.from(await response.arrayBuffer()).toString('base64'), PDF, 'the link serves the PDF');
    }
  },
  'records.file.upload.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const message = refused(expect, await call(rest(h, 'Sam'), R.FileUpload, { recordId: a.id, name: 'huge.pdf', contentType: 'application/pdf', contentBase64: tooBig() }), 'invalid_input', 'a file above the limit', 'contentBase64');
    mentions(expect, message, ['25 MB'], 'the error names the limit');
    expect.equal((await listed(h, expect, a.id)).files, [], 'nothing is stored');
  },
  'records.file.upload.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const sam = rest(h, 'Sam');
    for (const [name, type, content] of [['logo.svg', 'image/svg+xml', SVG], ['page.html', 'text/html', HTML]] as const) {
      const file = await upload(expect, sam, a.id, name, type, content);
      downloads(expect, await checkLink(h, expect, await done(expect, sam, R.FileLink, { fileId: file.id }, `opening ${name}`), name), name);
    }
  },
  'records.file.upload.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const file = await upload(expect, rest(h, 'Sam'), a.id);
    expect.refused(await call(rest(h, BIRCH_ADMIN, 'Birch'), R.FileLink, { fileId: file.id }), 'not_found', "the Admin of Birch asks for a link to Ada's PDF");
  },
  'records.file.upload.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const sam = rest(h, 'Sam');
    const file = await upload(expect, sam, a.id);
    await done(expect, sam, R.FileDelete, { fileId: file.id }, 'deleting the PDF');
    await undoLast(h, expect, sam, file.id, 'undoing');
    expect.ok((await listed(h, expect, a.id)).files.some((f) => f.id === file.id && f.deletedAt === null), "the PDF is back in Ada's files");
    await checkLink(h, expect, await done(expect, sam, R.FileLink, { fileId: file.id }, 'opening it'), 'the restored PDF');
  },
  'records.file.upload.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const file = await upload(expect, rest(h, 'Sam'), a.id);
    const link = await done(expect, rest(h, 'Sam'), R.FileLink, { fileId: file.id }, 'a link to the PDF');
    await passTo(h, Date.parse(link.expiresAt) + 60_000);
    await withRole(h, 'Kim', 'assigned', async () => {
      const opened = await open(h, link.url);
      expect.ok(opened.status >= 400, `Kim opening the expired copy is refused, got ${opened.status}`);
      expect.refused(await call(rest(h, 'Kim'), R.FileLink, { fileId: file.id }), 'not_found', 'Kim asks for a new link to the same file');
    });
  },
  'records.file.upload.ac7': async ({ h, expect }) => {
    const n = await northwind(h, expect, { ownerId: userId(h, 'Sam') });
    const file = await upload(expect, rest(h, 'Sam'), n.id, 'contract.pdf');
    await withRole(h, 'Kim', 'assigned', async () => {
      expect.refused(await call(rest(h, 'Kim'), R.FileLink, { fileId: file.id }), 'not_found', 'Kim asks for a link to the PDF by its id');
    });
  },
  'records.file.upload.ac8': async ({ h, expect }) => {
    const site = await project(h, expect, 'Website rebuild');
    const sam = rest(h, 'Sam');
    const brief = await upload(expect, sam, site.id, 'brief.pdf');
    expect.ok((await done(expect, sam, R.FileList, { recordId: site.id }, "listing the Project's files")).files.some((f) => f.id === brief.id), "the brief is listed in the Project's files");
    const response = await checkLink(h, expect, await done(expect, sam, R.FileLink, { fileId: brief.id }, 'opening it'), 'the brief');
    expect.equal(Buffer.from(await response.arrayBuffer()).toString('base64'), PDF, 'the link serves the brief');
  },
  'records.file.folders.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const sam = rest(h, 'Sam');
    const file = await upload(expect, sam, a.id);
    const { page, card, folder, file: row } = await filesCard(h, a.id);
    await card.getByTestId('files-new-folder').click();
    await card.getByTestId('files-folder-name').fill('Contracts');
    await card.getByTestId('files-folder-save').click();
    await folder('Contracts').waitFor({ state: 'visible', timeout: 20_000 });
    await row(file.name).getByTestId('files-move').click();
    await page.getByTestId('files-move-to').filter({ hasText: 'Contracts' }).first().click();
    const gone = await row(file.name).waitFor({ state: 'detached', timeout: 20_000 }).then(() => true, () => false);
    expect.ok(gone, 'the PDF leaves the top of the card once moved on the web');
    const after = await listed(h, expect, a.id);
    const contracts = after.folders.find((f) => f.name === 'Contracts');
    expect.ok(contracts !== undefined, 'the web made the folder Contracts');
    expect.equal(after.files.find((f) => f.id === file.id)?.folderId, contracts?.id, 'the PDF shows under Contracts');
    await folder('Contracts').getByTestId('files-folder-open').click();
    expect.ok(await row(file.name).waitFor({ state: 'visible', timeout: 20_000 }).then(() => true, () => false), 'and opening Contracts on the web shows it');
  },
  'records.file.folders.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await upload(expect, rest(h, 'Sam'), a.id);
    await withRole(h, 'Kim', VIEW_ONLY, async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, R.FileFolderCreate, { recordId: a.id, name: 'Contracts' }), `over ${d.surface}`);
    });
  },
  'records.file.folders.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const sam = rest(h, 'Sam');
    await done(expect, sam, R.FileFolderCreate, { recordId: a.id, name: 'Contracts' }, 'creating Contracts');
    const message = refused(expect, await call(sam, R.FileFolderCreate, { recordId: a.id, name: 'Contracts' }), 'invalid_input', 'a second Contracts', 'name');
    mentions(expect, message, ['Contracts'], 'the error names the clash');
  },
  'records.file.folders.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const sam = rest(h, 'Sam');
    const contracts = await done(expect, sam, R.FileFolderCreate, { recordId: a.id, name: 'Contracts' }, 'creating Contracts');
    const files = [await upload(expect, sam, a.id, 'one.pdf'), await upload(expect, sam, a.id, 'two.pdf')];
    for (const f of files) await done(expect, sam, R.FileMove, { fileId: f.id, folderId: contracts.id }, `moving ${f.name}`);
    const { page, folder, file: row } = await filesCard(h, a.id);
    await folder('Contracts').getByTestId('files-folder-menu').click({ timeout: 20_000 });
    await page.getByTestId('files-folder-delete').click();
    for (const f of files) expect.ok(await row(f.name).waitFor({ state: 'visible', timeout: 20_000 }).then(() => true, () => false), `${f.name} shows at the top of the card after deleting Contracts on the web`);
    const after = (await listed(h, expect, a.id)).files.filter((f) => files.some((x) => x.id === f.id));
    expect.equal(after.map((f) => [f.folderId, f.deletedAt]), [[null, null], [null, null]], 'both files move up one level');
  },
} satisfies Bindings;
