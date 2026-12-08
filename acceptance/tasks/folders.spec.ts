// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ASSIGNED_CRM, T, call, done, forbidden, mentions, only, project, refused, rest, task, undoLast, userId, withRole } from '../_support/crm.ts';
import { getProject } from './helpers.ts';

async function nested(h: Harness, expect: Expect) {
  const sam = rest(h, 'Sam');
  const p = await project(h, expect, 'Website rebuild', { ownerId: userId(h, 'Sam') }, 'Sam');
  const t = await task(h, expect, 'Design home page', { projectId: p.id }, 'Sam');
  const clients = await done(expect, sam, T.FolderCreate, { name: 'Clients' }, "creating 'Clients'");
  const retainers = await done(expect, sam, T.FolderCreate, { name: 'Retainers', parentId: clients.id }, "creating 'Retainers' inside it");
  await done(expect, sam, T.ProjectMove, { id: p.id, folderId: retainers.id }, "moving 'Website rebuild' into 'Retainers'");
  return { p, t, clients, retainers };
}

async function listed(h: Harness, expect: Expect, who = 'Sam') {
  return done(expect, rest(h, who), T.ProjectList, {}, `${who} opens the Projects list`);
}

const NESTED = ['projects.create', 'tasks.create'];

export const uses: BindingFile['uses'] = {
  'tasks.project.folders.ac1': [...NESTED, 'projects.list', 'projects.get'],
  'tasks.project.folders.ac2': [...NESTED, 'projects.list', 'projects.get'],
  'tasks.project.folders.ac3': ['projects.list'],
  'tasks.project.folders.ac4': [...NESTED, 'projects.list'],
  'tasks.project.folders.ac5': [...NESTED, 'projects.list'],
  'tasks.project.folders.ac6': [...NESTED, 'projects.list', 'projects.get', 'activity-log.undo'],
};

export default {
  'tasks.project.folders.ac1': async ({ h, expect }) => {
    const p = await project(h, expect, 'Website rebuild', { ownerId: userId(h, 'Sam') }, 'Sam');
    await task(h, expect, 'Design home page', { projectId: p.id }, 'Sam');
    const before = new Set((await listed(h, expect)).folders.map((f) => f.id));
    const browser = await h.browser();
    const page = await browser.page({ as: 'Sam', subAccount: 'Acme' });
    await page.goto(browser.path('Acme', 'tasks?view=projects'));
    await page.getByTestId('projects-view').waitFor({ state: 'visible', timeout: 20_000 });
    const folderRow = (name: string) => page.locator(`[data-testid="projects-folder"][data-name="${name}"]`).first();
    const newFolder = async (name: string) => {
      await page.getByTestId('projects-new-folder').click();
      await page.getByTestId('projects-folder-name').fill(name);
      await page.getByTestId('projects-folder-save').click();
      await folderRow(name).or(page.getByTestId('toast')).first().waitFor({ state: 'visible', timeout: 20_000 }).catch(() => undefined);
      const said = await page.getByTestId('toast').first().innerText({ timeout: 1_000 }).catch(() => '(no toast)');
      if (!(await folderRow(name).waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false))) {
        const folders = (await listed(h, expect)).folders.filter((f) => !before.has(f.id)).map((f) => f.name);
        const form = await page.getByTestId('projects-folder-name').isVisible().catch(() => false);
        throw new Error(`'${name}' does not show on the Projects view after saving it: toast ${JSON.stringify(said)}, folders made ${JSON.stringify(folders)}, name form still open ${String(form)}, rows ${JSON.stringify((await page.locator('tbody').innerText().catch(() => '')).slice(0, 200))}`);
      }
    };
    await newFolder('Clients');
    await folderRow('Clients').getByTestId('projects-folder-open').click();
    await newFolder('Retainers');
    await page.getByTestId('projects-path').getByRole('button', { name: 'All Projects' }).click();
    const row = page.locator('[data-testid="project-row"][data-name="Website rebuild"]').first();
    await row.getByTestId('project-move').click({ timeout: 20_000 });
    await page.getByTestId('project-move-to').filter({ hasText: 'Clients / Retainers' }).first().click();
    expect.ok(await row.waitFor({ state: 'detached', timeout: 20_000 }).then(() => true, () => false), "'Website rebuild' leaves the top once moved on the web");
    const list = await listed(h, expect);
    const made = list.folders.filter((f) => !before.has(f.id));
    const clients = made.find((f) => f.name === 'Clients');
    const retainers = made.find((f) => f.name === 'Retainers');
    if (!clients || !retainers) throw new Error(`the web made no 'Clients' and 'Retainers': ${JSON.stringify(made)}`);
    expect.equal(list.folders.find((f) => f.id === retainers.id)?.parentId, clients.id, "'Retainers' is inside 'Clients'");
    expect.equal(list.projects.find((x) => x.id === p.id)?.folderId, retainers.id, "'Website rebuild' shows under 'Clients' then 'Retainers'");
    expect.equal((await getProject(expect, rest(h, 'Sam'), p.id)).progress.total, 1, 'with its Tasks');
  },
  'tasks.project.folders.ac2': async ({ h, expect }) => {
    const { p, clients, retainers } = await nested(h, expect);
    const out = await done(expect, rest(h, 'Sam'), T.FolderDelete, { id: retainers.id }, "deleting 'Retainers'");
    expect.ok(out.movedProjectIds.includes(p.id), "'Website rebuild' is moved");
    const moved = await getProject(expect, rest(h, 'Sam'), p.id, 'no Project is deleted');
    expect.equal([moved.folderId, moved.deletedAt, moved.progress.total], [clients.id, null, 1], "'Website rebuild' moves up into 'Clients' with its Task");
    expect.ok(!(await listed(h, expect)).folders.some((f) => f.id === retainers.id), "'Retainers' is gone");
  },
  'tasks.project.folders.ac3': async ({ h, expect }) => {
    const clients = await done(expect, rest(h, 'Sam'), T.FolderCreate, { name: 'Clients' }, "creating 'Clients'");
    const before = (await listed(h, expect)).folders.length;
    await withRole(h, 'Kim', only('projects', ['view']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, T.FolderCreate, { name: 'Retainers', parentId: clients.id }), `creating a folder inside 'Clients' over ${d.surface}`);
      }
    });
    expect.equal((await listed(h, expect)).folders.length, before, 'nothing changes');
  },
  'tasks.project.folders.ac4': async ({ h, expect }) => {
    const { clients, retainers } = await nested(h, expect);
    const message = refused(expect, await call(rest(h, 'Sam'), T.FolderUpdate, { id: clients.id, parentId: retainers.id }), 'invalid_input', "moving 'Clients' into 'Retainers'", 'parentId');
    mentions(expect, message, ['inside itself'], 'a folder cannot go inside itself');
    expect.equal((await listed(h, expect)).folders.find((f) => f.id === clients.id)?.parentId, null, 'nothing changes');
  },
  'tasks.project.folders.ac5': async ({ h, expect }) => {
    const { retainers } = await nested(h, expect);
    await withRole(h, 'Kim', ASSIGNED_CRM, async () => {
      expect.ok(!(await listed(h, expect, 'Kim')).folders.some((f) => f.id === retainers.id), "'Retainers' is not shown to Kim");
    });
    expect.ok((await listed(h, expect)).folders.some((f) => f.id === retainers.id), 'while Sam sees it');
  },
  'tasks.project.folders.ac6': async ({ h, expect }) => {
    const { p, retainers } = await nested(h, expect);
    const sam = rest(h, 'Sam');
    await done(expect, sam, T.FolderDelete, { id: retainers.id }, "deleting 'Retainers'");
    await undoLast(h, expect, sam, retainers.id, 'undoing');
    expect.ok((await listed(h, expect)).folders.some((f) => f.id === retainers.id), "'Retainers' is back");
    expect.equal((await getProject(expect, sam, p.id)).folderId, retainers.id, "with 'Website rebuild' in it");
  },
} satisfies Bindings;
