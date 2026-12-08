// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as O from '../contracts/opportunities.ts';
import * as S from '../contracts/shared-items.ts';
import { ADMIN, OWNER, P, USER, account, as, bearer, lacking, memo, sub } from '../_support/platform.ts';
import { call, done, forbidden, loggedBy, mentions, poll, refused, withRole, ident } from '../_support/steps.ts';
import { SENDER_TOOLS, mailTo, sender } from '../_support/email.ts';
import { RUN_TOOLS, bob, email, key, live, manual, run, stepLog } from '../_support/workflows.ts';

const LABELS = 'record-labels';

async function labels(expect: Expect, h: Harness, subAccount: string) {
  const got = await done(expect, as(h, `${subAccount} Admin`, subAccount), P.SettingsGet, { key: LABELS }, `reading ${subAccount}'s record labels`);
  return JSON.stringify(got.value);
}

async function rename(h: Harness, expect: Expect, singular: string, plural: string) {
  return done(expect, as(h, ADMIN), P.RecordLabelsSet, { kind: 'opportunity', singular, plural }, `renaming Opportunities to ${plural}`);
}
const restoreLabels = (h: Harness, expect: Expect) => rename(h, expect, 'Opportunity', 'Opportunities');

async function first(h: Harness, expect: Expect, query: string, who = ADMIN) {
  const found = await done(expect, as(h, who), P.SettingsSearch, { query }, `searching Settings for '${query}'`);
  return found.results[0];
}

const openingHours = (h: Harness, expect: Expect) =>
  memo(h, 'opening hours', () => done(expect, as(h, ADMIN), P.CustomValueCreate, { name: 'opening hours', value: '9 to 17' }, "adding 'opening hours'"));

export const uses: BindingFile['uses'] = {
  'platform.settings.search.ac5': ['shared-items.create', 'shared-items.link', 'shared-items.lock', 'shared-items.unlink'],
  'platform.settings.record-labels.ac4': ['keys.create', 'opportunities.list', 'settings.get'],
  'platform.settings.record-labels.ac1': ['settings.get'],
  'platform.settings.record-labels.ac5': ['activity-log.list', 'activity-log.undo', 'settings.get'],
  'platform.settings.custom-values.ac1': ['custom-values.get'],
  'platform.settings.custom-values.ac5': ['activity-log.undo', 'custom-values.get', 'activity-log.list'],
  'platform.settings.custom-values.ac6': ['custom-values.get'],
  'platform.settings.custom-values.ac7': ['shared-items.create', 'shared-items.link', 'shared-items.unlink', 'custom-values.list'],
  'platform.settings.custom-values.ac3': ['custom-values.create', 'custom-values.get', 'custom-values.delete', ...RUN_TOOLS, ...SENDER_TOOLS],
  'platform.settings.custom-values.ac4': ['custom-values.create', 'contacts.create', 'conversations.send', ...RUN_TOOLS, ...SENDER_TOOLS],
};

export const pending: BindingFile['pending'] = {
};

export default {
  'platform.settings.search.ac1': async ({ h, expect }) => {
    const top = await first(h, expect, 'time zone');
    expect.ok(top && /time zone/i.test(top.name), `Acme's time zone setting comes first, got ${JSON.stringify(top)}`);
    const opened = await done(expect, as(h, ADMIN), P.SettingsGet, { key: top!.key }, 'opening it');
    expect.equal(opened.key, top!.key, 'the result opens its setting');
  },

  'platform.settings.search.ac2': async ({ h, expect }) => {
    const found = await done(expect, as(h, ADMIN), P.SettingsSearch, { query: 'deal stages' }, "searching for 'deal stages'");
    expect.ok(found.results.some((r) => /pipeline/i.test(r.name) && /opportunit/i.test(`${r.name} ${r.path}`)), `the pipeline settings of Opportunities are found, got ${JSON.stringify(found.results)}`);
  },

  'platform.settings.search.ac3': async ({ h, expect }) => {
    const roles = await first(h, expect, 'roles');
    expect.ok(roles, 'an Admin finds the Roles setting');
    await withRole(h, USER, lacking('roles', ['view', 'create', 'edit', 'delete', 'manage-settings']), async () => {
      const found = await done(expect, as(h, USER), P.SettingsSearch, { query: 'roles' }, "Sam searching for 'roles'");
      expect.ok(!found.results.some((r) => r.key === roles!.key), 'no Roles result is offered to Sam');
      forbidden(expect, await call(as(h, USER), P.SettingsGet, { key: roles!.key }), 'opening the Roles setting by its key is refused');
    });
  },

  'platform.settings.search.ac4': async ({ h, expect }) => {
    const found = await done(expect, as(h, ADMIN), P.SettingsSearch, { query: 'zzzz' }, "searching for 'zzzz'");
    expect.equal(found.results, [], 'no results');
    expect.equal(found.askAssistant, true, 'the page offers to ask the assistant');
  },

  'platform.settings.search.ac5': async ({ h, expect }) => {
    const format = await first(h, expect, 'date format');
    expect.ok(format, 'the date format setting is found');
    const item = await done(expect, account(h), S.SharedItemCreate, { kind: 'setting', key: format!.key, name: 'Date format', definition: { value: 'day-month-year' } }, "Harbor's date format as a Shared item");
    await done(expect, account(h), S.SharedItemLink, { id: item.id, subAccountIds: [sub(h, 'Acme')] }, 'linking it to Acme');
    await done(expect, account(h), S.SharedItemLock, { id: item.id, locked: true }, 'locking it');
    try {
      const shown = await done(expect, as(h, ADMIN), P.SettingsGet, { key: format!.key }, 'the Admin opening the date format');
      expect.equal({ source: shown.source, locked: shown.locked, editable: shown.editable }, { source: 'account', locked: true, editable: false }, 'set by the Account, locked, and not changeable here');
    } finally {
      await done(expect, account(h), S.SharedItemLock, { id: item.id, locked: false }, 'unlocking it');
      await done(expect, account(h), S.SharedItemUnlink, { id: item.id, subAccountIds: [sub(h, 'Acme')] }, 'unlinking it');
    }
  },

  'platform.settings.record-labels.ac1': async ({ h, expect }) => {
    try {
      const out = await rename(h, expect, 'Deal', 'Deals');
      expect.ok(out.labels.some((l) => l.kind === 'opportunity' && l.singular === 'Deal' && l.plural === 'Deals'), 'Acme calls them Deals');
      expect.ok((await labels(expect, h, 'Acme')).includes('Deals'), "Acme's labels say Deals");
      const birch = await labels(expect, h, 'Birch');
      expect.ok(!birch.includes('Deals') && birch.includes('Opportunities'), 'Birch still says Opportunities');
    } finally {
      await restoreLabels(h, expect);
    }
  },

  'platform.settings.record-labels.ac2': async ({ h, expect }) => {
    forbidden(expect, await call(as(h, USER), P.RecordLabelsSet, { kind: 'opportunity', singular: 'Deal', plural: 'Deals' }), 'Sam renaming Opportunities');
  },

  'platform.settings.record-labels.ac3': async ({ h, expect }) => {
    const text = refused(expect, await call(as(h, ADMIN), P.RecordLabelsSet, { kind: 'contact', singular: 'Company', plural: 'Companies' }), 'invalid_input', 'renaming Contacts to Company', 'singular');
    mentions(expect, text, ['taken'], 'the error says the name is taken');
    expect.ok(!(await labels(expect, h, 'Acme')).includes('"Companies","kind":"contact"'), 'nothing changes');
  },

  'platform.settings.record-labels.ac4': async ({ h, expect }) => {
    const key = await done(expect, as(h, ADMIN), P.KeyCreate, { name: 'deals reader', kind: 'scoped', rights: { opportunities: ['view'] } }, 'a scoped key for Acme');
    try {
      await rename(h, expect, 'Deal', 'Deals');
      const listed = await done(expect, bearer(h, key.secret), O.OpportunityList, {}, 'the App listing Opportunities through REST');
      expect.ok(Array.isArray(listed.opportunities), 'the call and its fields are unchanged');
    } finally {
      await restoreLabels(h, expect);
    }
  },

  'platform.settings.record-labels.ac5': async ({ h, expect }) => {
    await rename(h, expect, 'Deal', 'Deals');
    const log = await done(expect, as(h, ADMIN), P.ActivityList, { action: P.RecordLabelsSet.name, limit: 1 }, 'finding the rename in the Activity log');
    const entry = log.entries[0];
    expect.ok(entry, 'the rename is logged');
    const undone = await done(expect, as(h, ADMIN), P.ActivityUndo, { entryId: entry!.id }, 'undoing the rename');
    expect.equal(undone.undoOf, entry!.id, 'the undo is its own entry');
    expect.ok(!(await labels(expect, h, 'Acme')).includes('Deals'), 'Acme says Opportunities again');
  },

  'platform.settings.custom-values.ac1': async ({ h, expect }) => {
    const value = await openingHours(h, expect);
    expect.ok(value.reference.includes(value.id), 'it is inserted by a reference that names its id');
    const read = await done(expect, as(h, ADMIN), P.CustomValueGet, { id: value.id }, 'reading it');
    expect.equal(read.value, '9 to 17', 'it holds 9 to 17');
    await loggedBy(h, expect, value.id, ADMIN, 'adding it');
  },

  'platform.settings.custom-values.ac2': async ({ h, expect }) => {
    const value = await openingHours(h, expect);
    forbidden(expect, await call(as(h, USER), P.CustomValueUpdate, { id: value.id, value: '8 to 16' }), 'Sam changing it');
  },

  'platform.settings.custom-values.ac3': async ({ h, expect }) => {
    const value = await done(expect, as(h, ADMIN), P.CustomValueCreate, { name: `opening hours ${key('v')}`, value: '9 to 17' }, "adding 'opening hours'");
    const from = await sender(h, expect);
    const name = `Opening hours note ${key('w')}`;
    await live(h, expect, name, manual([email('Our hours', `We are open ${value.reference}.`, from.address)]), { type: 'informational:hours' });
    const text = refused(expect, await call(as(h, ADMIN), P.CustomValueDelete, { id: value.id }), 'invalid_input', "deleting 'opening hours'", 'id');
    mentions(expect, text, [name], 'the error names the workflow');
    expect.equal((await done(expect, as(h, ADMIN), P.CustomValueGet, { id: value.id }, 'reading it')).value, '9 to 17', 'the value stays');
  },

  'platform.settings.custom-values.ac4': async ({ h, expect }) => {
    const value = await done(expect, as(h, ADMIN), P.CustomValueCreate, { name: `opening hours ${key('v')}`, value: '9 to 17' }, "adding 'opening hours'");
    const from = await sender(h, expect);
    const mail = email('Our hours', `We are open ${value.reference}.`, from.address);
    const w = await live(h, expect, `Opening hours note ${key('w')}`, manual([mail]), { type: 'informational:hours' });
    await done(expect, as(h, ADMIN), P.CustomValueUpdate, { id: value.id, name: `hours ${key('h')}`, value: '8 to 16' }, "renaming it 'hours' and changing it to '8 to 16'");
    const b = await bob(h, expect);
    const mark = h.fakes.email.sent.length;
    const e = await run(h, expect, w.id, b.id);
    expect.equal(stepLog(expect, e, mail.id, 'the email step').outcome, 'done', 'the workflow sends the email');
    const got = await poll(async () => mailTo(h, mark, ident(h, 'bob@example.com')).at(-1) ?? null, 'the email at the fake provider');
    const body = `${got.text ?? ''} ${got.html ?? ''}`;
    expect.ok(body.includes('8 to 16') && !body.includes('9 to 17'), `the next email says '8 to 16': ${body.slice(0, 300)}`);
  },

  'platform.settings.custom-values.ac5': async ({ h, expect }) => {
    const value = await openingHours(h, expect);
    await done(expect, as(h, ADMIN), P.CustomValueUpdate, { id: value.id, value: '8 to 16' }, "changing it to '8 to 16'");
    const log = await done(expect, as(h, ADMIN), P.ActivityList, { recordId: value.id, limit: 1 }, 'the change in the log');
    await done(expect, as(h, ADMIN), P.ActivityUndo, { entryId: log.entries[0]!.id }, 'undoing it');
    expect.equal((await done(expect, as(h, ADMIN), P.CustomValueGet, { id: value.id }, 'reading it')).value, '9 to 17', 'it is 9 to 17 again');
  },

  'platform.settings.custom-values.ac6': async ({ h, expect }) => {
    const value = await openingHours(h, expect);
    expect.refused(await call(as(h, 'Birch Admin', 'Birch'), P.CustomValueGet, { id: value.id }), 'not_found', "Birch's Admin reading Acme's value");
  },

  'platform.settings.custom-values.ac7': async ({ h, expect }) => {
    const item = await done(expect, account(h, OWNER), S.SharedItemCreate, { kind: 'custom-value', name: 'support line', definition: { value: '+12025550123' } }, "Harbor's 'support line'");
    const both = [sub(h, 'Acme'), sub(h, 'Birch')];
    await done(expect, account(h, OWNER), S.SharedItemLink, { id: item.id, subAccountIds: both }, 'linking it to Acme and Birch');
    try {
      for (const name of ['Acme', 'Birch']) {
        const list = await done(expect, as(h, `${name} Admin`, name), P.CustomValueList, {}, `${name}'s custom values`);
        const found = list.customValues.find((v) => v.name === 'support line');
        expect.equal(found?.source, 'account', `${name} shows 'support line' as set by the Account`);
      }
    } finally {
      await done(expect, account(h, OWNER), S.SharedItemUnlink, { id: item.id, subAccountIds: both }, 'unlinking it');
    }
  },
} satisfies Bindings;
