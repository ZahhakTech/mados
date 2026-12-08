// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { HARBOR_ADMIN, OWNER, P, account, as, lacking, listedForApproval, sub, waits } from '../_support/platform.ts';
import { O, S, copyIn, frontDeskItem, introCall, item, pipeline, salesItem, stageNames } from '../_support/setup.ts';
import { call, done, entries, forbidden, mentions, refused, withRole } from '../_support/steps.ts';

const PIPELINE = ['pipelines.create', 'pipelines.get', 'pipelines.list'];
const CALENDAR = ['calendars.create', 'calendars.get', 'calendars.list'];

export const uses: BindingFile['uses'] = {
  'shared-items.link.ac1': [...PIPELINE, 'shared-items.get'],
  'shared-items.link.ac2': [...CALENDAR, 'shared-items.get'],
  'shared-items.link.ac6': PIPELINE,
  'shared-items.link.ac7': [...PIPELINE, 'shared-items.get', 'activity-log.list', 'activity-log.undo'],
  'shared-items.link.ac8': ['approvals.list', 'shared-items.get'],
};

export default {
  'shared-items.link.ac1': async ({ h, expect }) => {
    const sales = await salesItem(h, expect, ['Acme', 'Birch']);
    const copies = [copyIn(h, sales, 'Acme'), copyIn(h, sales, 'Birch')];
    for (const [name, copy] of [['Acme', copies[0]!], ['Birch', copies[1]!]] as const) {
      expect.equal({ state: copy.state, version: copy.version }, { state: 'following', version: 1 }, `${name} follows 'Sales' at version 1`);
      expect.equal(stageNames(await pipeline(h, expect, name, copy.objectId)), ['New', 'Proposal', 'Won back'], `${name}'s copy has those stages`);
    }
    const grouped = (await entries(h, copies.map((c) => c.objectId))).filter((e) => copies.every((c) => e.lines.some((l) => l.recordId === c.objectId)));
    expect.equal(grouped.length, 1, 'one Activity log entry names both');
  },

  'shared-items.link.ac2': async ({ h, expect }) => {
    const call_ = await introCall(h, expect);
    const linked = await done(expect, account(h, OWNER), S.SharedItemLink, { id: call_.id, subAccountIds: [sub(h, 'Birch')] }, "linking 'Intro call' to Birch");
    const copy = copyIn(h, linked.item, 'Birch');
    expect.equal(copy.enabled, false, "Birch's copy stays off");
    expect.ok(copy.bindings.some((b) => b.kind === 'user' && b.value === null), 'until a Birch User is chosen to be booked');
  },

  'shared-items.link.ac3': async ({ h, expect }) => {
    const sales = await salesItem(h, expect, []);
    expect.refused(await call(as(h, 'Lee', null), S.SharedItemLink, { id: sales.id, subAccountIds: [sub(h, 'Acme')] }), 'not_found', "Lee linking 'Sales' to Acme");
    expect.equal((await item(h, expect, sales.id)).copies.length, 0, 'nothing is linked');
  },

  'shared-items.link.ac4': async ({ h, expect }) => {
    const sales = await salesItem(h, expect, []);
    await withRole(h, HARBOR_ADMIN, lacking('shared-items', ['create']), async () => {
      forbidden(expect, await call(as(h, HARBOR_ADMIN, null), S.SharedItemLink, { id: sales.id, subAccountIds: [sub(h, 'Acme')] }), 'linking without create in Shared items');
    });
    expect.equal((await item(h, expect, sales.id)).copies.length, 0, 'nothing is linked');
  },

  'shared-items.link.ac5': async ({ h, expect }) => {
    const outcome = await call(account(h, OWNER), S.SharedItemCreate, { kind: 'phone-number', name: 'Acme main number', definition: { number: '+12025550100' } });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'linking a phone number', 'kind'), ['phone number'], 'the error says phone numbers cannot be linked, and why');
  },

  'shared-items.link.ac6': async ({ h, expect }) => {
    const name = `Sales ${Date.now()}`;
    const own = await done(expect, as(h, 'Birch Admin', 'Birch'), O.PipelineCreate, { name, stages: [{ name: 'Lead' }] }, "Birch's own 'Sales'");
    const sales = await salesItem(h, expect, [], undefined, name);
    const preview = await done(expect, account(h, OWNER), S.SharedItemLink, { id: sales.id, subAccountIds: [sub(h, 'Birch')], preview: true }, 'previewing the link');
    expect.equal(preview.results[0]?.clash?.id, own.id, "the preview names Birch's own 'Sales'");
    const linked = await done(expect, account(h, OWNER), S.SharedItemLink, { id: sales.id, subAccountIds: [sub(h, 'Birch')] }, 'linking it');
    const copy = copyIn(h, linked.item, 'Birch');
    expect.ok(copy.objectId !== own.id, "the linked copy sits beside Birch's own");
    const list = await done(expect, as(h, 'Birch Admin', 'Birch'), O.PipelineList, {}, "Birch's pipelines");
    expect.equal(list.pipelines.filter((p) => p.name === name).length, 2, 'both are there');
    expect.equal(stageNames(await pipeline(h, expect, 'Birch', own.id)), ['Lead'], "Birch's own is untouched");
  },

  'shared-items.link.ac7': async ({ h, expect }) => {
    const sales = await salesItem(h, expect, ['Birch']);
    await done(expect, account(h, OWNER), S.SharedItemUnlink, { id: sales.id, subAccountIds: [sub(h, 'Birch')] }, "unlinking Birch's copy");
    expect.equal((await item(h, expect, sales.id)).copies.length, 0, "Birch's copy became Birch's own");
    const log = await done(expect, account(h, OWNER), P.ActivityList, { recordId: sales.id, wholeAccount: true, limit: 1 }, 'the unlink in the log');
    await done(expect, account(h, OWNER), P.ActivityUndo, { entryId: log.entries[0]!.id }, 'undoing it');
    expect.equal(copyIn(h, await item(h, expect, sales.id), 'Birch').state, 'following', "Birch's copy follows Harbor's item again");
  },

  'shared-items.link.ac8': async ({ h, expect }) => {
    const role = await frontDeskItem(h, expect);
    const assistant = h.assistant(OWNER, { subAccount: null });
    const id = waits(expect, await call(assistant.driver('mcp'), S.SharedItemLink, { id: role.id, subAccountIds: [sub(h, 'Acme'), sub(h, 'Birch')] }), "the assistant linking 'Front desk'");
    await listedForApproval(h, expect, id, OWNER, null);
    expect.equal((await item(h, expect, role.id)).copies.length, 0, 'nothing is linked until then');
  },
} satisfies Bindings;

