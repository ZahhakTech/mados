// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { calendar } from '../_support/calendars.ts';
import {
  BIRCH_ADMIN, LEE, SMS_TOOLS, TRIGGERS, USER, W, addTag, call, chain, done, draft, forbidden, key, lacking, mentions, parse, refused, rest, shapeOf, smsFrom, trigger, wait,
  withRole, withoutIds, type Step,
} from './helpers-build.ts';
import { loggedAs, scopedKey } from '../_support/platform.ts';

export const uses: BindingFile['uses'] = {
  'workflows.definition.ac1': ['workflows.create'],
  'workflows.definition.ac2': ['workflows.create'],
  'workflows.definition.ac3': ['workflows.list'],
  'workflows.definition.ac4': ['workflows.list'],
  'workflows.definition.ac5': ['workflows.create', 'workflows.publish', 'calendars.create', ...SMS_TOOLS],
  'workflows.definition.ac6': ['workflows.create', 'workflows.credentials.create'],
  'workflows.definition.ac7': ['workflows.create', 'workflows.get', 'keys.create'],
  'workflows.definition.ac8': ['workflows.create'],
};

const vip = () => trigger(TRIGGERS.tagAdded, { tag: 'vip' });

export default {
  'workflows.definition.ac1': async ({ h, expect }) => {
    const steps: Step[] = [addTag('one'), addTag('two'), wait(1, 'days'), addTag('three')];
    const made = await draft(h, expect, 'Welcome series', chain([vip()], steps));
    const sam = rest(h, USER);
    const file = (await done(expect, sam, W.Export, { id: made.id }, 'exporting it')).file;
    expect.equal(parse(file)['format'], W.FORMAT, 'the file carries the format version');
    const copy = await done(expect, sam, W.Import, { file }, 'importing the file');
    expect.ok(copy.id !== made.id, 'a new draft');
    expect.equal(copy.status, 'draft', 'the import is a draft');
    expect.equal(shapeOf(copy.draft), shapeOf(made.draft), 'it holds the same trigger, steps and wait');
    const again = (await done(expect, sam, W.Export, { id: copy.id }, 'exporting the copy')).file;
    expect.equal(withoutIds(parse(again)), withoutIds(parse(file)), 'exporting it gives the same file apart from ids and name');
  },
  'workflows.definition.ac7': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', chain([vip()], [addTag('one')]));
    const file = (await done(expect, rest(h, USER), W.Export, { id: made.id }, 'exporting a definition file')).file;
    const app = await scopedKey(h, expect, { workflows: ['create'] });
    const copy = await done(expect, app.driver, W.Import, { file, name: `Imported by an App ${Date.now()}` }, 'the App importing the file through REST');
    const read = await done(expect, rest(h, USER), W.WorkflowGet, { id: copy.id }, 'reading the import');
    expect.equal(read.status, 'draft', 'a draft is created');
    expect.equal(shapeOf(read.draft), shapeOf(made.draft), 'holding the file’s definition');
    await loggedAs(h, expect, copy.id, 'app', app.key.id, 'the Activity log names the App');
  },
  'workflows.definition.ac2': async ({ h, expect }) => {
    const made = await draft(h, expect, 'Welcome series', chain([vip()], [addTag('one')]));
    await withRole(h, USER, lacking('workflows', ['export']), async () => {
      for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.Export, { id: made.id }), `exporting over ${d.surface}`);
    });
  },
  'workflows.definition.ac3': async ({ h, expect }) => {
    const name = `Broken file ${Date.now()}`;
    const file = JSON.stringify({ format: W.FORMAT, name, type: 'marketing', triggers: [], steps: [{ id: 'a', kind: 'tags', action: 'add', tags: ['x'], next: 'b' }, { id: 'b', tags: ['y'] }], settings: {} });
    const cli = h.as(USER, { subAccount: 'Acme' }).driver('cli');
    refused(expect, await call(cli, W.Import, { file, name }), 'invalid_input', 'importing it through the CLI', 'file.steps.1');
    const listed = await done(expect, rest(h, USER), W.WorkflowList, { q: name, limit: 10 }, 'listing');
    expect.equal(listed.workflows.length, 0, 'no draft is created');
  },
  'workflows.definition.ac4': async ({ h, expect }) => {
    const name = `Future file ${Date.now()}`;
    const file = JSON.stringify({ format: 99, name, type: 'marketing', triggers: [], steps: [], settings: {} });
    const message = refused(expect, await call(rest(h, USER), W.Import, { file, name }), 'invalid_input', 'importing a newer format', 'file.format');
    mentions(expect, message, [String(W.FORMAT)], 'it says which format versions the server reads');
    expect.equal((await done(expect, rest(h, USER), W.WorkflowList, { q: name, limit: 10 }, 'listing')).workflows.length, 0, 'no draft is created');
  },
  'workflows.definition.ac5': async ({ h, expect }) => {
    const consultation = await calendar(h, expect, 'Consultation', {}, { subAccount: 'Birch' });
    const text = await smsFrom(h, expect, 'Your consultation is coming up', key('sms'), 'Birch main number');
    const waitId = key('wait');
    const steps: Step[] = [{ id: waitId, kind: 'wait', until: { appointment: { offsetMinutes: -60 } } }, text];
    const source = await draft(h, expect, 'Birch reminders', chain([trigger(TRIGGERS.appointmentBooked, { calendarId: consultation.id })], steps), { who: BIRCH_ADMIN, subAccount: 'Birch' });
    const file = (await done(expect, rest(h, LEE, 'Birch'), W.Export, { id: source.id }, 'Lee exports it from Birch')).file;
    const cedar = rest(h, LEE, 'Cedar');
    const copy = await done(expect, cedar, W.Import, { file }, 'Lee imports it into Cedar');
    const kinds = copy.bindings.filter((b) => b.value === null).map((b) => b.kind).sort();
    expect.ok(kinds.includes('channel-account') && kinds.includes('calendar'), `the draft asks for a sender number and a Calendar in Cedar, got ${JSON.stringify(copy.bindings)}`);
    const outcome = await call(cedar, W.WorkflowPublish, { id: copy.id });
    expect.refused(outcome, 'invalid_input', 'publishing before both are chosen');
    if (!outcome.ok) {
      const paths = (outcome.error.fields ?? []).map((f) => f.path);
      for (const b of copy.bindings.filter((x) => x.value === null)) expect.ok(paths.includes(`bindings.${b.key}`), `the refusal names the binding ${b.key}, got ${JSON.stringify(paths)}`);
    }
  },
  'workflows.definition.ac6': async ({ h, expect }) => {
    const secret = `tok-${Date.now()}-do-not-leak`;
    const credential = await done(expect, rest(h, USER), W.CredentialCreate, { name: 'Hooks token', kind: 'bearer', secret }, 'storing the credential');
    const hook: Step = { id: key('hook'), kind: 'webhook', method: 'POST', url: 'https://hooks.example.com/new', credentialId: credential.id };
    const made = await draft(h, expect, 'Welcome series', chain([vip()], [hook]));
    const file = (await done(expect, rest(h, USER), W.Export, { id: made.id }, 'exporting it')).file;
    expect.ok(!file.includes(secret), 'the file holds no secret');
    expect.ok(file.includes('Hooks token') || file.includes(credential.id), 'the file names the credential');
    const copy = await done(expect, rest(h, USER), W.Import, { file }, 'importing the file');
    expect.ok(copy.bindings.some((b) => b.kind === 'credential' && b.value === null), `importing asks for a credential to be chosen, got ${JSON.stringify(copy.bindings)}`);
  },
  'workflows.definition.ac8': async ({ h, expect }) => {
    const theirs = await draft(h, expect, 'Birch onboarding', chain([vip()], [addTag('one')]), { who: BIRCH_ADMIN, subAccount: 'Birch' });
    const outcome = await call(rest(h, USER), W.Export, { id: theirs.id });
    expect.refused(outcome, 'not_found', 'Sam exports it by its id');
  },
} satisfies Bindings;
