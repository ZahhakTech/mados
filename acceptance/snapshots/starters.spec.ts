// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { HARBOR_ADMIN, OWNER, account, as, lacking, sub } from '../_support/platform.ts';
import { N, apply, inSub } from '../_support/setup.ts';
import { BR, S, open } from '../_support/sites.ts';
import * as W from '../contracts/workflows.ts';
import { call, done, forbidden, mentions, refused, rest, withRole } from '../_support/steps.ts';
import { ASK_TOOLS, askFor, cardOf } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import * as O from '../contracts/opportunities.ts';
import * as K from '../contracts/calendars.ts';

async function starter(h: Harness, expect: Expect, type: string) {
  const list = await done(expect, account(h), N.StarterList, {}, 'listing the starters');
  const found = list.starters.find((s) => s.businessType.toLowerCase().includes(type));
  if (!found) throw new Error(`no ${type} starter among ${list.starters.map((s) => s.businessType).join(', ')}`);
  return found;
}

export const uses: BindingFile['uses'] = {
  'snapshots.starters.ac1': ['snapshots.starters.list', 'snapshots.apply', 'snapshots.history.get', 'pipelines.get', 'calendars.get', 'sites.forms.get', 'sites.previews.create', 'brands.theme.get', 'workflows.get'],
  'snapshots.starters.ac2': ['snapshots.get'],
  'snapshots.starters.ac7': [...ASK_TOOLS, 'snapshots.starters.list', 'snapshots.apply', 'pipelines.list', 'calendars.list'],
};

export const pending: BindingFile['pending'] = {
  'snapshots.starters.ac6': 'needs a release of ours that updates a starter after an Account copied and applied it, which the harness cannot ship',
};

export default {
  'snapshots.starters.ac1': async ({ h, expect }) => {
    const plumbing = await starter(h, expect, 'plumb');
    const cedar = sub(h, 'Cedar');
    const job = await apply(h, expect, { starterId: plumbing.id, subAccountIds: [cedar] }, 'applying the plumbing starter to Cedar');
    const result = job.results.find((r) => r.subAccountId === cedar);
    expect.equal([result?.status, result?.error ?? null], ['done', null], `the starter is applied to Cedar (${JSON.stringify(result).slice(0, 600)})`);
    const copied = (kind: string) => (result?.copied ?? []).filter((c) => c.kind === kind);
    expect.equal(['pipeline', 'calendar', 'form', 'workflow'].map((k) => copied(k).length > 0), [true, true, true, true], `Cedar gets its pipeline, Calendar, form and workflows (copied ${JSON.stringify(result?.copied.map((c) => [c.kind, c.name]))})`);
    const d = inSub(h, 'Cedar');
    for (const c of copied('pipeline')) expect.equal((await done(expect, d, O.PipelineGet, { id: c.newId }, `reading the pipeline '${c.name}' in Cedar`)).name, c.name, `Cedar has the pipeline '${c.name}'`);
    for (const c of copied('calendar')) expect.equal((await done(expect, d, K.CalendarGet, { id: c.newId }, `reading the Calendar '${c.name}' in Cedar`)).name, c.name, `Cedar has the Calendar '${c.name}'`);
    const primary = (await done(expect, d, BR.ThemeGet, {}, "reading Cedar's Brand")).colours.primary.toLowerCase();
    for (const c of copied('form')) {
      const got = await done(expect, d, S.FormGet, { id: c.newId }, `reading the form '${c.name}' in Cedar`);
      const shown = await open(h, (await done(expect, d, S.PreviewCreate, { projectId: got.projectId }, `previewing the form '${c.name}'`)).url);
      expect.ok(shown.body.toLowerCase().includes(primary), `the form '${c.name}' shows in the Brand's styles (${primary})`);
    }
    for (const c of copied('workflow')) {
      expect.equal(c.enabled, false, `the workflow '${c.name}' is off until bound`);
      expect.equal((await done(expect, d, W.WorkflowGet, { id: c.newId }, `reading the workflow '${c.name}' in Cedar`)).status, 'draft', `the workflow '${c.name}' is not live`);
    }
  },
  'snapshots.starters.ac2': async ({ h, expect }) => {
    const dentist = await starter(h, expect, 'dent');
    const copy = await done(expect, account(h), N.SnapshotCopy, { starterId: dentist.id }, "copying the dentist starter into Harbor's Snapshots");
    expect.equal(copy.latestVersion, 1, 'an editable Snapshot at version 1');
    expect.equal(copy.source.kind, 'starter', 'that names the starter as its source');
    expect.ok(copy.source.name && /dent/i.test(copy.source.name), 'the dentist starter');
  },

  'snapshots.starters.ac3': async ({ h, expect }) => {
    const plumbing = await starter(h, expect, 'plumb');
    await withRole(h, HARBOR_ADMIN, lacking('snapshots', ['edit']), async () => {
      forbidden(expect, await call(as(h, HARBOR_ADMIN, null), N.SnapshotApply, { starterId: plumbing.id, subAccountIds: [sub(h, 'Cedar')] }), 'applying a starter without edit');
    });
  },

  'snapshots.starters.ac4': async ({ h, expect }) => {
    const cli = h.as(OWNER, { subAccount: null }).driver('cli');
    const text = refused(expect, await call(cli, N.SnapshotApply, { starterId: 'no-such-starter', subAccountIds: [sub(h, 'Cedar')] }), 'invalid_input', 'applying a starter id that does not exist through the CLI', 'starterId');
    mentions(expect, text, ['no-such-starter'], 'the error names the id');
  },

  'snapshots.starters.ac5': async ({ h, expect }) => {
    const list = await done(expect, account(h), N.StarterList, {}, 'listing the starters');
    expect.ok(list.starters.length > 0 && list.starters.every((s) => !s.healthcare), 'no healthcare starter is listed');
  },
  'snapshots.starters.ac7': async ({ h, expect }) => {
    await funded(h, expect);
    const dentist = await starter(h, expect, 'dent');
    const acme = h.world.subAccount('Acme').id;
    const pipelines = async () => (await done(expect, rest(h, 'Acme Admin'), O.PipelineList, {}, "Acme's pipelines")).pipelines.map((p) => p.name);
    const calendars = async () => (await done(expect, rest(h, 'Acme Admin'), K.CalendarList, {}, "Acme's Calendars")).calendars.map((c) => c.name);
    const before = { pipelines: await pipelines(), calendars: await calendars() };
    const asked = await askFor(h, expect, 'Acme Admin', 'We are a dental practice: set Acme up', [{ tool: 'snapshots.apply', input: { starterId: dentist.id, subAccountIds: [acme] } }]);
    const card = cardOf(expect, asked, 'snapshots.apply', "applying the dentist starter");
    mentions(expect, `${card.summary} ${JSON.stringify(card.input)}`, ['pipeline', 'calendar'], "the card shows the dentist starter's pipeline and Calendar");
    expect.equal({ pipelines: await pipelines(), calendars: await calendars() }, before, 'nothing is created until the Admin confirms the card');
  },
} satisfies Bindings;
