// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  USER, VIEW_ONLY, W, addTag, call, done, draft, entries, folder, forbidden, forgetFolders, get, manual, mentions, refused, rest, undoLast, userId, withRole,
} from './helpers-build.ts';

export const uses: BindingFile['uses'] = {
  'workflows.folders.ac1': ['workflows.create', 'workflows.list'],
  'workflows.folders.ac2': ['workflows.list'],
  'workflows.folders.ac3': ['workflows.create', 'workflows.list'],
  'workflows.folders.ac5': ['workflows.create', 'workflows.get'],
  'workflows.folders.ac6': ['workflows.create', 'workflows.get', 'activity-log.undo'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.folders.ac1': async ({ h, expect }) => {
    const quote = await draft(h, expect, 'Quote follow-up', manual([addTag('quoted')]));
    const sales = await folder(h, expect, ['Sales']);
    const followUps = await folder(h, expect, ['Sales', 'Follow-ups']);
    const moved = await done(expect, rest(h, USER), W.Move, { ids: [quote.id], folderId: followUps }, "moving 'Quote follow-up' there");
    expect.equal(moved.results.map((r) => r.ok), [true], 'the move succeeds');
    const list = await done(expect, rest(h, USER), W.WorkflowList, { folderId: followUps, limit: 50 }, 'the list of that folder');
    const row = list.workflows.find((w) => w.id === quote.id);
    expect.equal(row?.folderPath, ['Sales', 'Follow-ups'], "the list shows it under 'Sales / Follow-ups'");
    for (const id of [sales, followUps, quote.id]) {
      const logged = (await entries(h, id)).filter((e) => e.principalKind === 'user' && e.principalId === userId(h, USER));
      expect.ok(logged.length > 0, `each change is logged (${id})`);
    }
  },
  'workflows.folders.ac2': async ({ h, expect }) => {
    const name = `Refused ${Date.now()}`;
    await withRole(h, USER, VIEW_ONLY, async () => {
      for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.FolderCreate, { name }), `creating a folder over ${d.surface}`);
    });
    const list = await done(expect, rest(h, USER), W.WorkflowList, { limit: 200 }, 'the list');
    expect.ok(!list.workflows.some((w) => w.folderPath.includes(name)), 'nothing changes');
  },
  'workflows.folders.ac3': async ({ h, expect }) => {
    const sales = await folder(h, expect, ['Sales']);
    const followUps = await folder(h, expect, ['Sales', 'Follow-ups']);
    const message = refused(expect, await call(rest(h, USER), W.FolderUpdate, { id: sales, parentId: followUps }), 'invalid_input', "moving 'Sales' into 'Follow-ups'", 'parentId');
    mentions(expect, message, ['itself'], 'a folder cannot go inside itself');
    const marker = await draft(h, expect, 'Marker', manual([addTag('marker')]));
    await done(expect, rest(h, USER), W.Move, { ids: [marker.id], folderId: followUps }, "putting a workflow in 'Follow-ups'");
    const list = await done(expect, rest(h, USER), W.WorkflowList, { folderId: followUps, limit: 50 }, "listing 'Follow-ups'");
    expect.equal(list.workflows.find((w) => w.id === marker.id)?.folderPath, ['Sales', 'Follow-ups'], "nothing moves: 'Follow-ups' is still inside 'Sales'");
  },
  'workflows.folders.ac4': async ({ h, expect }) => {
    await folder(h, expect, ['Sales']);
    const message = refused(expect, await call(rest(h, USER), W.FolderCreate, { name: 'sales' }), 'invalid_input', "creating 'sales' at the top level", 'name');
    mentions(expect, message, ['sales'], 'the error says the name is taken in that folder');
  },
  'workflows.folders.ac5': async ({ h, expect }) => {
    const sales = await folder(h, expect, ['Sales']);
    const followUps = await folder(h, expect, ['Sales', 'Follow-ups']);
    const three = [];
    for (const name of ['Promo one', 'Promo two', 'Promo three']) three.push(await draft(h, expect, name, manual([addTag('promo')])));
    await done(expect, rest(h, USER), W.Move, { ids: three.map((w) => w.id), folderId: sales }, "putting three workflows in 'Sales'");
    const out = await done(expect, rest(h, USER), W.FolderDelete, { id: sales }, "deleting 'Sales'");
    forgetFolders(h);
    expect.equal([...out.movedWorkflows].sort(), three.map((w) => w.id).sort(), 'the three workflows move up');
    expect.equal(out.movedFolders, [followUps], "'Follow-ups' moves up");
    for (const w of three) {
      const now = await get(h, expect, w.id);
      expect.equal({ folderId: now.folderId, deleted: now.deletedAt }, { folderId: null, deleted: null }, `${w.name} is at the top level and not deleted`);
    }
  },
  'workflows.folders.ac6': async ({ h, expect }) => {
    const archive = await folder(h, expect, ['Archive']);
    const sales = await folder(h, expect, ['Sales']);
    const quote = await draft(h, expect, 'Quote follow-up', manual([addTag('quoted')]));
    await done(expect, rest(h, USER), W.Move, { ids: [quote.id], folderId: archive }, "putting it in 'Archive'");
    await done(expect, rest(h, USER), W.Move, { ids: [quote.id], folderId: sales }, "moving it into 'Sales'");
    await undoLast(h, expect, rest(h, USER), quote.id, 'undoing the move');
    expect.equal((await get(h, expect, quote.id)).folderId, archive, 'it is back in its old folder');
  },
} satisfies Bindings;
