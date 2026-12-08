// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { holdJob } from '../../tests/src/hold.ts';
import { ADMIN, HARBOR_ADMIN, OWNER, account, as, lacking, listedForApproval, only, sub, uid, waits } from '../_support/platform.ts';
import { O, S, addStage, copyIn, frontDeskItem, introCall, introCallV2, item, pipeline, salesItem, stageNames, stages, waitPush } from '../_support/setup.ts';
import { call, done, entries, forbidden, many, withRole } from '../_support/steps.ts';

const V2 = stages('New', 'Proposal', 'Won back', 'Negotiation');
const MANAGES_PIPELINES = only({ 'shared-items': ['view', 'create', 'edit'], opportunities: ['view', 'manage-settings'] });
const LINK = ['shared-items.create', 'shared-items.link', 'shared-items.get', 'pipelines.create', 'pipelines.get', 'pipelines.list', 'pipelines.update'];

async function whileCedarIsHeld<T>(reply: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), 10_000);
  });
  try {
    return await Promise.race([reply, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export const uses: BindingFile['uses'] = {
  'shared-items.push.ac1': [...LINK, 'shared-items.override'],
  'shared-items.push.ac2': [...LINK, 'contacts.create', 'opportunities.create', 'opportunities.get'],
  'shared-items.push.ac3': LINK,
  'shared-items.push.ac4': LINK,
  'shared-items.push.ac5': LINK,
  'shared-items.push.ac6': LINK,
  'shared-items.push.ac7': ['shared-items.create', 'shared-items.link', 'shared-items.get', 'calendars.create', 'calendars.get', 'calendars.list', 'calendars.update'],
  'shared-items.push.ac8': ['shared-items.create', 'shared-items.link', 'shared-items.get', 'roles.list', 'approvals.list'],
};

export default {
  'shared-items.push.ac1': async ({ h, expect }) => {
    const sales = await salesItem(h, expect, ['Acme', 'Birch']);
    await done(expect, as(h, 'Birch Admin', 'Birch'), S.SharedItemOverride, { id: sales.id }, "Birch overriding its copy");
    await addStage(h, expect, 'Birch', copyIn(h, sales, 'Birch').objectId, 'Local');
    const out = await done(expect, account(h, OWNER), S.SharedItemPublish, { id: sales.id, definition: V2 }, "publishing version 2 with 'Negotiation'");
    expect.equal(out.preview.update, [sub(h, 'Acme')], 'the preview lists Acme to update');
    expect.equal(out.preview.skipped.map((s) => s.subAccountId), [sub(h, 'Birch')], 'and Birch skipped');
    const push = await waitPush(h, expect, out.push!.id);
    const acme = copyIn(h, sales, 'Acme').objectId;
    expect.ok(stageNames(await pipeline(h, expect, 'Acme', acme)).includes('Negotiation'), "Acme's 'Sales' has 'Negotiation'");
    expect.ok(!stageNames(await pipeline(h, expect, 'Birch', copyIn(h, sales, 'Birch').objectId)).includes('Negotiation'), 'Birch is untouched');
    expect.ok(push.entryId && (await entries(h, acme)).some((e) => e.id === push.entryId), 'under one grouped Activity log entry');
  },

  'shared-items.push.ac2': async ({ h, expect }) => {
    const sales = await salesItem(h, expect, ['Acme']);
    const before = await pipeline(h, expect, 'Acme', copyIn(h, sales, 'Acme').objectId);
    const newStage = before.stages.find((s) => s.name === 'New')!;
    const people = await many(h, expect, 12);
    const ids: string[] = [];
    for (const [i, contactId] of people.entries()) {
      ids.push((await done(expect, as(h, ADMIN), O.OpportunityCreate, { name: `Deal ${i}`, pipelineId: before.id, stageId: newStage.id, contactId }, `Opportunity ${i + 1} in 'New'`)).id);
    }
    const renamed = { stages: V2.stages.map((s) => (s.key === 'new' ? { key: 'new', name: 'Lead' } : s)) };
    const out = await done(expect, account(h, OWNER), S.SharedItemPublish, { id: sales.id, definition: renamed }, "publishing version 2, which renames 'New' to 'Lead'");
    await waitPush(h, expect, out.push!.id);
    const after = await pipeline(h, expect, 'Acme', before.id);
    expect.equal(after.stages.find((s) => s.id === newStage.id)?.name, 'Lead', "the stage keeps its id and is called 'Lead'");
    for (const id of ids) {
      const o = await done(expect, as(h, ADMIN), O.OpportunityGet, { id }, 'reading an Opportunity');
      expect.equal({ pipeline: o.pipelineId, stage: o.stageId }, { pipeline: before.id, stage: newStage.id }, 'it is in Lead, not moved or copied');
    }
  },

  'shared-items.push.ac3': async ({ h, expect }) => {
    const sales = await salesItem(h, expect, ['Acme', 'Cedar']);
    const out = await done(expect, account(h, OWNER), S.SharedItemPublish, { id: sales.id, definition: V2 }, 'pushing version 2 to Acme and Cedar');
    await waitPush(h, expect, out.push!.id);
    const rolled = await done(expect, account(h, OWNER), S.PushRollback, { id: out.push!.id }, 'rolling the push back');
    expect.ok(rolled.status === 'rolled-back' && rolled.results.every((r) => r.status === 'rolled-back'), 'both return to version 1 in one step');
    for (const name of ['Acme', 'Cedar']) {
      const copy = copyIn(h, await item(h, expect, sales.id), name);
      expect.equal(copy.version, 1, `${name} is on version 1`);
      expect.ok(!stageNames(await pipeline(h, expect, name, copy.objectId)).includes('Negotiation'), `${name} has no 'Negotiation'`);
    }
    expect.ok((await entries(h, copyIn(h, sales, 'Acme').objectId)).some((e) => e.undoOf === out.push!.entryId || e.action.includes('rollback')), 'the rollback is logged');
  },

  'shared-items.push.ac4': async ({ h, expect }) => {
    const sales = await salesItem(h, expect, ['Acme', 'Cedar']);
    const held = await holdJob(h, 'shared-items.push', sub(h, 'Cedar'));
    const publishing = call(account(h, OWNER), S.SharedItemPublish, { id: sales.id, definition: V2, stageSize: 1 });
    let pushId = '';
    try {
      await held.reached("the push at Cedar's stage");
      const answered = await whileCedarIsHeld(publishing, "publishing did not answer while Cedar's stage was held");
      pushId = expect.done<{ push?: { id: string } | null }>(answered, 'publishing version 2').push?.id ?? '';
      const paused = await whileCedarIsHeld(call(account(h, OWNER), S.PushPause, { id: pushId }), "pausing did not answer while Cedar's stage was held");
      expect.equal(expect.done<{ status: string }>(paused, 'pausing the push after Acme').status, 'paused', 'the push is paused');
    } finally {
      await held.release();
      await publishing;
    }
    expect.equal(copyIn(h, await item(h, expect, sales.id), 'Cedar').version, 1, 'Cedar stays on version 1 while it is paused');
    expect.equal(copyIn(h, await item(h, expect, sales.id), 'Acme').version, 2, 'Acme has version 2');
    await done(expect, account(h, OWNER), S.PushPause, { id: pushId, resume: true }, 'resuming the push');
    await waitPush(h, expect, pushId);
    expect.equal(copyIn(h, await item(h, expect, sales.id), 'Cedar').version, 2, 'once resumed, Cedar has version 2');
  },

  'shared-items.push.ac5': async ({ h, expect }) => {
    const sales = await salesItem(h, expect, ['Acme', 'Cedar']);
    await withRole(h, 'Lee', MANAGES_PIPELINES, async () => {
      const out = await done(expect, as(h, 'Lee', null), S.SharedItemPublish, { id: sales.id, definition: V2 }, 'Lee publishing version 2');
      const skipped = out.preview.skipped.find((s) => s.subAccountId === sub(h, 'Acme'));
      expect.ok(skipped && /reach/i.test(skipped.reason), 'the preview says Acme is outside his reach');
      expect.equal(out.preview.update, [sub(h, 'Cedar')], 'only Cedar is updated');
      await waitPush(h, expect, out.push!.id, 'Lee');
    });
    const now = await item(h, expect, sales.id);
    expect.equal([copyIn(h, now, 'Acme').version, copyIn(h, now, 'Cedar').version], [1, 2], 'Acme stays on version 1');
  },

  'shared-items.push.ac6': async ({ h, expect }) => {
    const sales = await salesItem(h, expect, ['Acme']);
    await withRole(h, HARBOR_ADMIN, lacking('shared-items', ['edit']), async () => {
      forbidden(expect, await call(as(h, HARBOR_ADMIN, null), S.SharedItemPublish, { id: sales.id, definition: V2 }), 'publishing without edit in Shared items');
    });
    expect.equal((await item(h, expect, sales.id)).version, 1, 'nothing changes');
  },

  'shared-items.push.ac7': async ({ h, expect }) => {
    const intro = await introCall(h, expect);
    await done(expect, account(h, OWNER), S.SharedItemLink, { id: intro.id, subAccountIds: [sub(h, 'Acme'), sub(h, 'Cedar')], bindings: { [sub(h, 'Acme')]: { 'user-to-book': uid(h, 'Acme Admin') } } }, "linking 'Intro call' to Acme and Cedar");
    const out = await done(expect, account(h, OWNER), S.SharedItemPublish, { id: intro.id, definition: introCallV2(h) }, 'pushing version 2, which needs a User binding');
    const push = await waitPush(h, expect, out.push!.id);
    const cedar = push.results.find((r) => r.subAccountId === sub(h, 'Cedar'));
    expect.ok(cedar?.status === 'failed' && /bind|user/i.test(cedar.reason ?? ''), 'Cedar is listed as failed with that reason');
    expect.equal(push.results.find((r) => r.subAccountId === sub(h, 'Acme'))?.status, 'updated', 'Acme is updated');
    expect.equal(copyIn(h, await item(h, expect, intro.id), 'Cedar').version, 1, 'Cedar stays on version 1');
  },

  'shared-items.push.ac8': async ({ h, expect }) => {
    const role = await frontDeskItem(h, expect, ['Acme', 'Birch']);
    const assistant = h.assistant(OWNER, { subAccount: null });
    const id = waits(expect, await call(assistant.driver('mcp'), S.SharedItemPublish, { id: role.id, definition: { rights: { contacts: ['view', 'create', 'delete'] } } }), 'the assistant publishing a version that adds delete');
    await listedForApproval(h, expect, id, OWNER, null);
    expect.equal((await item(h, expect, role.id)).version, 1, 'no copy changes until then');
  },
} satisfies Bindings;
