// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ADMIN, BIRCH_ADMIN, OWNER, P, USER, account, as, sub, without } from '../_support/platform.ts';
import { O, S, addStage, copyIn, item, pipeline, salesItem, stageNames, type Item } from '../_support/setup.ts';
import { call, done, forbidden, mentions, refused } from '../_support/steps.ts';

async function overridden(h: Harness, expect: Expect): Promise<Item> {
  const sales = await salesItem(h, expect, ['Acme', 'Birch']);
  await done(expect, as(h, ADMIN), S.SharedItemOverride, { id: sales.id }, "overriding Acme's copy");
  await addStage(h, expect, 'Acme', copyIn(h, sales, 'Acme').objectId, 'Site visit');
  return sales;
}

const lock = (h: Harness, expect: Expect, id: string, locked = true) => done(expect, account(h, OWNER), S.SharedItemLock, { id, locked }, locked ? "locking 'Sales'" : "unlocking 'Sales'");

const LINK = ['shared-items.create', 'shared-items.link', 'pipelines.create', 'pipelines.get', 'pipelines.list'];

const hours = (days: readonly ('mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun')[], opens: string, closes: string) => ({ weekly: days.map((day) => ({ day, windows: [{ opens, closes }] })), exceptions: [] });
const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri'] as const;

async function hoursLinkedToBirch(h: Harness, expect: Expect): Promise<string> {
  const made = await done(expect, account(h, OWNER), S.SharedItemCreate, { kind: 'setting', key: 'general.business-hours', name: 'Harbor opening hours', definition: { value: hours(WEEKDAYS, '09:00', '17:00') } }, "Harbor's business hours as a Shared item");
  await done(expect, account(h, OWNER), S.SharedItemLink, { id: made.id, subAccountIds: [sub(h, 'Birch')] }, 'linking them to Birch');
  return made.id;
}

function notesIn(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(notesIn);
  if (value === null || typeof value !== 'object') return [];
  const own = Object.entries(value).flatMap(([key, v]) => (key === 'note' && typeof v === 'string' && v.trim() !== '' ? [v] : []));
  return [...own, ...Object.values(value).flatMap(notesIn)];
}

export const uses: BindingFile['uses'] = {
  'shared-items.override.ac1': [...LINK, 'shared-items.get', 'pipelines.update'],
  'shared-items.override.ac2': [...LINK, 'shared-items.get', 'pipelines.update'],
  'shared-items.override.ac3': LINK,
  'shared-items.override.ac4': [...LINK, 'shared-items.get', 'pipelines.update'],
  'shared-items.override.ac5': [...LINK, 'shared-items.get'],
  'shared-items.override.ac6': [...LINK, 'shared-items.get', 'pipelines.update'],
  'shared-items.override.ac7': [...LINK, 'shared-items.get', 'pipelines.update', 'activity-log.list', 'activity-log.undo'],
  'shared-items.override.ac8': ['shared-items.create', 'shared-items.link', 'shared-items.unlink', 'settings.get', 'settings.business-hours.get'],
  'shared-items.override.ac9': ['shared-items.create', 'shared-items.link', 'shared-items.lock', 'shared-items.unlink', 'settings.business-hours.set', 'settings.business-hours.get'],
  'shared-items.override.ac10': ['shared-items.create', 'shared-items.link', 'shared-items.publish', 'shared-items.push', 'shared-items.unlink', 'settings.get', 'settings.business-hours.set', 'settings.business-hours.get', 'activity-log.list', 'activity-log.undo'],
  'shared-items.override.ac11': ['shared-items.create', 'shared-items.link', 'shared-items.unlink', 'settings.business-hours.set', 'settings.business-hours.get'],
};

export default {
  'shared-items.override.ac1': async ({ h, expect }) => {
    const sales = await overridden(h, expect);
    expect.ok(stageNames(await pipeline(h, expect, 'Acme', copyIn(h, sales, 'Acme').objectId)).includes('Site visit'), 'the copy keeps the stage');
    expect.equal(copyIn(h, await item(h, expect, sales.id), 'Acme').state, 'overridden', "Harbor's view shows Acme's copy as overridden");
  },

  'shared-items.override.ac2': async ({ h, expect }) => {
    const sales = await salesItem(h, expect, ['Acme', 'Birch']);
    await lock(h, expect, sales.id);
    mentions(expect, refused(expect, await call(as(h, ADMIN), S.SharedItemOverride, { id: sales.id }), 'forbidden', "adding a stage to Acme's locked copy"), ['Harbor'], 'saying Harbor locked it');
    const p = await pipeline(h, expect, 'Acme', copyIn(h, sales, 'Acme').objectId);
    expect.ok(!(await call(as(h, ADMIN), O.PipelineUpdate, { id: p.id, stages: [...p.stages.map((s) => ({ id: s.id, name: s.name })), { name: 'Site visit' }] })).ok, 'the copy cannot be edited');
  },

  'shared-items.override.ac3': async ({ h, expect }) => {
    const sales = await salesItem(h, expect, ['Acme', 'Birch']);
    await without(h, USER, 'opportunities', ['manage-settings'], async () => {
      forbidden(expect, await call(as(h, USER), S.SharedItemOverride, { id: sales.id }), "Sam overriding Acme's copy");
    });
  },

  'shared-items.override.ac4': async ({ h, expect }) => {
    const sales = await overridden(h, expect);
    const preview = await done(expect, account(h, OWNER), S.SharedItemFollow, { id: sales.id, subAccountId: sub(h, 'Acme'), preview: true }, 'previewing the return to following');
    expect.ok(preview.lost.some((c) => c.description.includes('Site visit')), "the preview names 'Site visit' as a change that will be lost");
    const followed = await done(expect, account(h, OWNER), S.SharedItemFollow, { id: sales.id, subAccountId: sub(h, 'Acme') }, 'returning it to following');
    expect.equal({ state: followed.copy.state, version: followed.copy.version }, { state: 'following', version: sales.version }, 'Acme follows the latest version');
    expect.ok(!stageNames(await pipeline(h, expect, 'Acme', followed.copy.objectId)).includes('Site visit'), "'Site visit' is gone");
  },

  'shared-items.override.ac5': async ({ h, expect }) => {
    const sales = await salesItem(h, expect, ['Acme', 'Birch']);
    expect.equal((await done(expect, account(h, OWNER), S.SharedItemFollow, { id: sales.id, subAccountId: sub(h, 'Birch') }, "returning Birch's following copy to following")).lost, [], 'nothing is lost');
    expect.equal(copyIn(h, await item(h, expect, sales.id), 'Birch').state, 'following', 'nothing changes');
  },

  'shared-items.override.ac6': async ({ h, expect }) => {
    const sales = await overridden(h, expect);
    const preview = await done(expect, account(h, OWNER), S.SharedItemLock, { id: sales.id, locked: true, preview: true }, "previewing the lock");
    expect.equal(preview.overridden, [sub(h, 'Acme')], "the lock's preview names Acme");
    await lock(h, expect, sales.id);
    const copy = copyIn(h, await item(h, expect, sales.id), 'Acme');
    expect.equal({ state: copy.state, readOnly: copy.readOnly }, { state: 'overridden', readOnly: true }, 'Acme keeps its overridden copy, which can no longer be edited');
    expect.ok(stageNames(await pipeline(h, expect, 'Acme', copy.objectId)).includes('Site visit'), 'with its own changes');
  },

  'shared-items.override.ac7': async ({ h, expect }) => {
    const sales = await overridden(h, expect);
    await done(expect, account(h, OWNER), S.SharedItemFollow, { id: sales.id, subAccountId: sub(h, 'Acme') }, "returning Acme's copy to following");
    const log = await done(expect, account(h, OWNER), P.ActivityList, { recordId: copyIn(h, sales, 'Acme').objectId, wholeAccount: true, limit: 1 }, 'the change in the log');
    await done(expect, account(h, OWNER), P.ActivityUndo, { entryId: log.entries[0]!.id }, 'undoing it');
    const copy = copyIn(h, await item(h, expect, sales.id), 'Acme');
    expect.equal(copy.state, 'overridden', "Acme's overridden copy is back");
    expect.ok(stageNames(await pipeline(h, expect, 'Acme', copy.objectId)).includes('Site visit'), "with 'Site visit'");
  },
  'shared-items.override.ac9': async ({ h, expect }) => {
    const id = await hoursLinkedToBirch(h, expect);
    const birch = as(h, BIRCH_ADMIN, 'Birch');
    await lock(h, expect, id);
    try {
      const before = await done(expect, birch, P.BusinessHoursGet, {}, "Birch's hours from Harbor's locked copy");
      refused(expect, await call(birch, P.BusinessHoursSetTool, { hours: hours(['sat'], '10:00', '14:00') }), 'forbidden', "Birch's Admin editing hours Harbor locked");
      expect.equal((await done(expect, birch, P.BusinessHoursGet, {}, "Birch's hours after")).text, before.text, 'Birch keeps the locked hours');
    } finally {
      await lock(h, expect, id, false);
      await call(account(h, OWNER), S.SharedItemUnlink, { id, subAccountIds: [sub(h, 'Birch')] });
    }
  },

  'shared-items.override.ac8': async ({ h, expect }) => {
    const id = await hoursLinkedToBirch(h, expect);
    const birch = as(h, BIRCH_ADMIN, 'Birch');
    try {
      const first = await done(expect, birch, P.SettingsGet, { key: 'general.business-hours' }, "Birch's hours setting, from Harbor's copy");
      expect.equal(first.source, 'account', "Birch's hours follow Harbor's copy before Birch overrides it");
      await done(expect, birch, S.SharedItemOverride, { id }, "Birch's Admin overriding Birch's copy of Harbor's hours");
      const setting = await done(expect, birch, P.SettingsGet, { key: 'general.business-hours' }, "Birch's hours setting once overridden");
      const read = await done(expect, birch, P.BusinessHoursGet, {}, "Birch's hours once overridden");
      expect.equal(
        { setting: setting.source, hours: read.source },
        { setting: 'sub-account', hours: 'sub-account' },
        "an overridden copy reads as Birch's own in settings.get and settings.business-hours.get alike",
      );
    } finally {
      await call(account(h, OWNER), S.SharedItemUnlink, { id, subAccountIds: [sub(h, 'Birch')] });
    }
  },
  'shared-items.override.ac10': async ({ h, expect }) => {
    const id = await hoursLinkedToBirch(h, expect);
    const birch = as(h, BIRCH_ADMIN, 'Birch');
    const source = async (what: string) => {
      const setting = await done(expect, birch, P.SettingsGet, { key: 'general.business-hours' }, `${what}: the setting`);
      const read = await done(expect, birch, P.BusinessHoursGet, {}, `${what}: the hours`);
      return { setting: setting.source, hours: read.source, text: read.text };
    };
    try {
      expect.equal((await source("Birch's hours from Harbor's copy")).setting, 'account', "Birch's hours follow Harbor's copy at first");
      const saved = await done(expect, birch, P.BusinessHoursSetTool, { hours: hours(['mon', 'wed', 'fri'], '08:00', '12:00') }, "Birch's Admin saving hours of their own");
      const own = await source("Birch's hours after the save");
      expect.equal({ setting: own.setting, hours: own.hours }, { setting: 'sub-account', hours: 'sub-account' }, "the save makes Birch's copy its own, in the setting and the hours alike");
      await done(expect, account(h, OWNER), S.SharedItemPublish, { id, definition: { value: hours(WEEKDAYS, '07:00', '19:00') } }, 'Harbor publishing new hours');
      await done(expect, account(h, OWNER), S.SharedItemPush, { id, subAccountIds: [sub(h, 'Birch')] }, 'Harbor pushing them to Birch');
      expect.equal((await source("Birch's hours after Harbor's push")).text, saved.text, "Harbor's push leaves Birch's own hours as Birch saved them");
      const log = await done(expect, birch, P.ActivityList, { action: 'settings.business-hours.set', limit: 1 }, "Birch's save in the log");
      const entry = log.entries[0];
      expect.ok(entry !== undefined, "Birch's save has its Activity log entry");
      const raw = await call(birch, P.ActivityList, { action: 'settings.business-hours.set', limit: 1 });
      const notes = raw.ok ? notesIn(raw.data) : [];
      expect.ok(notes.some((note) => /follow/i.test(note)), `the save's entry carries the copy's note that it stopped following (notes: ${JSON.stringify(notes)})`);
      if (entry) await done(expect, birch, P.ActivityUndo, { entryId: entry.id }, "Birch's Admin undoing the save");
      expect.equal((await source("Birch's hours after the undo")).setting, 'account', "undone, Birch's copy follows Harbor's again");
    } finally {
      await call(account(h, OWNER), S.SharedItemUnlink, { id, subAccountIds: [sub(h, 'Birch')] });
    }
  },
  'shared-items.override.ac11': async ({ h, expect }) => {
    const id = await hoursLinkedToBirch(h, expect);
    try {
      await without(h, 'Lee', 'settings', ['manage-settings'], async () => {
        const birch = as(h, 'Lee', 'Birch');
        const before = await done(expect, birch, P.BusinessHoursGet, {}, "Birch's hours before");
        forbidden(expect, await call(birch, P.BusinessHoursSetTool, { hours: hours(['sat'], '10:00', '14:00') }), "saving hours with edit but not manage-settings in Settings");
        expect.equal((await done(expect, birch, P.BusinessHoursGet, {}, "Birch's hours after")).text, before.text, 'nothing is saved, and the copy still follows Harbor');
      });
    } finally {
      await call(account(h, OWNER), S.SharedItemUnlink, { id, subAccountIds: [sub(h, 'Birch')] });
    }
  },
} satisfies Bindings;
