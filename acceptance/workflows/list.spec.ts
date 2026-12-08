// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  BIRCH_ADMIN, NO_VIEW, TRIGGERS, USER, W, addTag, call, chain, done, draft, email, folder, forbidden, key, publish, rest, template, trigger, userId, withRole, type Step,
} from './helpers-build.ts';

export const uses: BindingFile['uses'] = {
  'workflows.list.ac1': ['workflows.create', 'workflows.publish', 'workflows.move', 'workflows.folders.create'],
  'workflows.list.ac3': ['workflows.create', 'workflows.publish'],
  'workflows.list.ac4': ['workflows.folders.create'],
  'workflows.list.ac5': ['workflows.create'],
  'workflows.list.ac6': ['workflows.create', 'email-templates.create'],
};

export const pending: BindingFile['pending'] = {};

const tagged = (tag: string) => chain([trigger(TRIGGERS.tagAdded, { tag })], [addTag(`${tag}-done`)]);

export default {
  'workflows.list.ac1': async ({ h, expect }) => {
    const sales = await folder(h, expect, ['Sales']);
    const inSales: string[] = [];
    for (let i = 0; i < 30; i++) {
      const made = await draft(h, expect, `Workflow ${i + 1}`, tagged(`t${i}`));
      if (i < 12) await publish(h, expect, made.id);
      if (i < 5 || (i >= 12 && i < 15)) {
        await done(expect, rest(h, USER), W.Move, { ids: [made.id], folderId: sales }, "putting it in 'Sales'");
        if (i < 5) inSales.push(made.id);
      }
    }
    const list = await done(expect, rest(h, USER), W.WorkflowList, { status: ['published'], folderId: sales, limit: 100 }, "filtering for published workflows in 'Sales'");
    expect.equal(list.workflows.map((w) => w.id).sort(), inSales.sort(), 'the 5 show');
    for (const w of list.workflows) {
      expect.ok(w.triggers.length === 1 && w.triggers[0]?.kind === TRIGGERS.tagAdded, `${w.name} shows its triggers`);
      expect.equal(w.liveVersion, 1, `${w.name} shows its live version`);
      expect.equal(w.lastPublished?.publishedBy, { kind: 'user', id: userId(h, USER) }, `${w.name} shows its last publisher`);
      expect.equal(w.counts.active, 0, `${w.name} shows its active count`);
    }
  },
  'workflows.list.ac2': async ({ h, expect }) => {
    await withRole(h, USER, NO_VIEW, async () => {
      for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.WorkflowList, {}), `opening the list over ${d.surface}`);
    });
  },
  'workflows.list.ac3': async ({ h, expect }) => {
    const good = [];
    const bad = [];
    for (let i = 0; i < 3; i++) good.push(await draft(h, expect, `Good ${i + 1}`, tagged(`good${i}`)));
    for (let i = 0; i < 2; i++) {
      const empty: Step = { id: key('sms'), kind: 'send', channel: 'sms' };
      bad.push(await draft(h, expect, `Broken ${i + 1}`, chain([trigger(TRIGGERS.tagAdded, { tag: `bad${i}` })], [empty])));
    }
    const out = await done(expect, rest(h, USER), W.Bulk, { ids: [...good, ...bad].map((w) => w.id), action: 'publish' }, 'publishing them together');
    expect.equal(out.results.length, 5, 'a result for each workflow');
    for (const w of good) expect.equal(out.results.find((r) => r.id === w.id)?.ok, true, `${w.name} is published`);
    for (const w of bad) {
      const r = out.results.find((x) => x.id === w.id);
      expect.equal(r?.ok, false, `${w.name} is reported`);
      expect.ok((r?.problems.length ?? 0) > 0, `${w.name} is reported with its problems`);
    }
  },
  'workflows.list.ac4': async ({ h, expect }) => {
    const birchFolder = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), W.FolderCreate, { name: `Birch folder ${Date.now()}` }, 'a Birch folder');
    expect.refused(await call(rest(h, USER), W.WorkflowList, { folderId: birchFolder.id }), 'not_found', "Sam lists workflows filtered by a Birch folder's id");
  },
  'workflows.list.ac5': async ({ h, expect }) => {
    const one = await draft(h, expect, 'Welcome series', tagged('w1'));
    const two = await draft(h, expect, 'Welcome back', tagged('w2'));
    const list = await done(expect, rest(h, USER), W.WorkflowList, { q: 'WELCOME', limit: 200 }, "searching for 'WELCOME'");
    const ids = list.workflows.map((w) => w.id);
    expect.ok(ids.includes(one.id) && ids.includes(two.id), 'both show');
  },
  'workflows.list.ac6': async ({ h, expect }) => {
    const welcome = await template(h, expect, `Welcome ${Date.now()}`);
    const using = (name: string) => draft(h, expect, name, chain([trigger(TRIGGERS.tagAdded, { tag: key('t') })], [{ ...email('Welcome', 'Hi'), emailTemplateId: welcome.id } as Step]));
    const one = await using('Welcome series');
    const two = await using('Welcome back');
    await draft(h, expect, 'Other email', chain([trigger(TRIGGERS.tagAdded, { tag: key('t') })], [email('Other', 'Hi')]));
    const list = await done(expect, rest(h, USER), W.WorkflowList, { templateId: welcome.id, limit: 200 }, "filtering by the template 'Welcome'");
    expect.equal(list.workflows.map((w) => w.id).sort(), [one.id, two.id].sort(), 'those two show');
  },
} satisfies Bindings;
