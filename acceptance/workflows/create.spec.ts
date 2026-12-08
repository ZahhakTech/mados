// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { calendar } from '../_support/calendars.ts';
import {
  BIRCH_ADMIN, MISSING, NO_CREATE, TRIGGERS, USER, W, addTag, call, chain, done, draft, forbidden, loggedBy, loggedByAssistant, mentions, refused, rest, sms, staff,
  trigger, undoLast, withRole,
} from './helpers-build.ts';

export const uses: BindingFile['uses'] = {
  'workflows.create.ac1': ['workflows.list'],
  'workflows.create.ac2': ['workflows.list'],
  'workflows.create.ac3': ['workflows.list'],
  'workflows.create.ac4': ['workflows.list'],
  'workflows.create.ac7': ['calendars.create', 'workflows.export', 'workflows.publish', 'workflows.update'],
  'workflows.create.ac8': ['activity-log.undo', 'workflows.list'],
};

export const pending: BindingFile['pending'] = {};

async function named(h: Harness, expect: Expect, q: string, trash = false) {
  const list = await done(expect, rest(h, USER), W.WorkflowList, { q, limit: 200, ...(trash ? { trash: true } : {}) }, `listing workflows named ${q}`);
  return list.workflows.filter((w) => w.name === q);
}

export default {
  'workflows.create.ac1': async ({ h, expect }) => {
    for (const d of staff(h, USER)) {
      const name = `Welcome series ${d.surface}`;
      expect.equal((await named(h, expect, name)).length, 0, `Acme has no workflow called '${name}'`);
      const made = await done(expect, d, W.WorkflowCreate, { name, type: 'marketing' }, `creating '${name}' over ${d.surface}`);
      expect.equal({ status: made.status, liveVersion: made.liveVersion, type: made.type }, { status: 'draft', liveVersion: null, type: 'marketing' }, 'a marketing draft with no version');
      const listed = await named(h, expect, name);
      expect.equal(listed.map((w) => [w.id, w.status, w.liveVersion, w.type]), [[made.id, 'draft', null, 'marketing']], 'it shows in the list as a draft with no version and the marketing Purpose');
      await loggedBy(h, expect, made.id, USER, 'the create');
    }
  },
  'workflows.create.ac2': async ({ h, expect }) => {
    const name = `Refused ${Date.now()}`;
    await withRole(h, USER, NO_CREATE, async () => {
      for (const d of staff(h, USER)) forbidden(expect, await call(d, W.WorkflowCreate, { name, type: 'marketing' }), `creating a workflow over ${d.surface}`);
    });
    expect.equal((await named(h, expect, name)).length, 0, 'nothing is written');
  },
  'workflows.create.ac3': async ({ h, expect }) => {
    const before = (await done(expect, rest(h, USER), W.WorkflowList, { limit: 1 }, 'counting workflows')).count;
    for (const d of staff(h, USER)) {
      const message = refused(expect, await call(d, W.WorkflowCreate, { name: '   ', type: 'marketing' }), 'invalid_input', `a name of only spaces over ${d.surface}`, 'name');
      mentions(expect, message, ['name'], 'the error says a workflow needs a name');
    }
    expect.equal((await done(expect, rest(h, USER), W.WorkflowList, { limit: 1 }, 'counting workflows')).count, before, 'nothing is written');
  },
  'workflows.create.ac4': async ({ h, expect }) => {
    const name = `Newsletter ${Date.now()}`;
    const message = refused(expect, await call(rest(h, USER), W.WorkflowCreate, { name, type: 'newsletter' }), 'invalid_input', 'the type newsletter through REST', 'type');
    mentions(expect, message, ['marketing'], 'the error lists the allowed values');
    expect.equal((await named(h, expect, name)).length, 0, 'nothing is written');
  },
  'workflows.create.ac5': async ({ h, expect }) => {
    const assistant = h.assistant(USER, { subAccount: 'Acme' });
    const definition = chain([trigger(TRIGGERS.tagAdded, { tag: 'quoted' })], [sms('Thanks for your interest')]);
    const made = await done(expect, assistant.driver('mcp'), W.WorkflowCreate, { name: 'Quote follow-up', type: 'marketing', from: definition }, 'the assistant creates the draft');
    expect.equal(made.status, 'draft', 'the draft is saved without any approval');
    expect.equal(made.draft.steps.map((s) => s.kind), ['send'], 'it holds the SMS step');
    expect.equal(made.draft.triggers.map((t) => t.kind), [TRIGGERS.tagAdded], 'and the tag trigger');
    await loggedByAssistant(h, expect, made.id, assistant.grant.id, USER, 'the create');
  },
  'workflows.create.ac6': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const theirs = await call(birch, W.WorkflowGet, { id: made.id });
    const missing = await call(birch, W.WorkflowGet, { id: MISSING });
    expect.refused(theirs, 'not_found', 'the Admin of Birch opens it by its id');
    expect.refused(missing, 'not_found', 'an id that never existed');
    if (!theirs.ok && !missing.ok) expect.equal(theirs.error.message, missing.error.message, 'exactly as for an id that never existed');
  },
  'workflows.create.ac7': async ({ h, expect }) => {
    const birchCalendar = await calendar(h, expect, 'Consultation', {}, { subAccount: 'Birch' });
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const source = await done(
      expect,
      birch,
      W.WorkflowCreate,
      { name: 'Appointment reminders', type: 'marketing', from: chain([trigger(TRIGGERS.appointmentBooked, { calendarId: birchCalendar.id })], [addTag('reminded')]) },
      'the ready-made definition',
    );
    const file = (await done(expect, birch, W.Export, { id: source.id }, 'its file')).file;
    const made = await done(expect, rest(h, USER), W.WorkflowCreate, { name: 'Appointment reminders', type: 'marketing', from: file }, 'creating a workflow from it');
    expect.equal(made.draft.steps.length, 1, 'the draft holds its steps');
    const need = made.bindings.find((b) => b.kind === 'calendar');
    expect.ok(need && need.value === null, `it asks for one of Acme's Calendars, got ${JSON.stringify(made.bindings)}`);
    if (!need) return;
    refused(expect, await call(rest(h, USER), W.WorkflowPublish, { id: made.id }), 'invalid_input', 'publishing before a Calendar is chosen', `bindings.${need.key}`);
    const acmeCalendar = await calendar(h, expect, 'Consultation');
    await done(expect, rest(h, USER), W.WorkflowUpdate, { id: made.id, bindings: { [need.key]: acmeCalendar.id } }, 'choosing an Acme Calendar');
    await done(expect, rest(h, USER), W.WorkflowPublish, { id: made.id }, 'publishing once one is chosen');
  },
  'workflows.create.ac8': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series');
    await undoLast(h, expect, rest(h, USER), made.id, 'undoing the create');
    expect.refused(await call(rest(h, USER), W.WorkflowGet, { id: made.id }), 'not_found', 'the workflow leaves the live list');
    const trash = await done(expect, rest(h, USER), W.WorkflowList, { trash: true, q: 'Welcome series', limit: 200 }, 'the trash');
    expect.ok(trash.workflows.some((w) => w.id === made.id && w.deletedAt !== null), 'the workflow goes to the trash');
  },
} satisfies Bindings;
