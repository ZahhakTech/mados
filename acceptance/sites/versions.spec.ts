// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  DAY, KIM, PL, S, USER, VIEW_ONLY, acmeHome, addressOf, asKim, assistant, call, done, firstPage, forbiddenEach, getProject, heading, lastEntry, loggedByAssistant,
  open, publish, refused, rest, savePage, section, texts, undo, web, type Project,
} from './helpers.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.pages.update'];

export const uses: BindingFile['uses'] = {
  'sites.version.restore.ac1': [...BASE, 'sites.projects.publish'],
  'sites.version.restore.ac2': BASE,
  'sites.version.restore.ac3': BASE,
  'sites.version.restore.ac4': BASE,
  'sites.version.restore.ac5': BASE,
  'sites.version.restore.ac6': [...BASE, 'grants.create'],
};

const hero = (p: Project): string => texts(firstPage(p).document.body)[0] ?? '';

async function threeDays(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0]) {
  const site = await acmeHome(h, expect);
  const say = async (words: string) => (await savePage(h, expect, site, firstPage(site).id, { document: web([section(heading(words))]) })).project.version;
  const monday = await say('Monday hero');
  await h.clock.advance(DAY);
  const tuesday = await say('Tuesday hero');
  await h.clock.advance(DAY);
  const today = await say('Today hero');
  return { site: await getProject(h, expect, site.id), monday, tuesday, today };
}

export default {
  'sites.version.restore.ac1': async ({ h, expect }) => {
    const { site, monday } = await threeDays(h, expect);
    const live = await publish(h, expect, site);
    const restored = await done(expect, rest(h, USER), S.VersionRestore, { projectId: site.id, version: monday }, "restoring Monday's version");
    expect.equal(hero(restored), 'Monday hero', "the draft matches Monday's");
    const newest = (await done(expect, rest(h, USER), S.VersionsList, { projectId: site.id, limit: 1 }, 'listing versions')).versions[0];
    expect.equal([newest?.version, newest?.restoredFrom, newest?.by.id], [restored.version, monday, h.world.user(USER).id], 'a new version records the restore and names the User');
    const shown = await open(h, addressOf(live));
    expect.ok(shown.body.includes('Today hero') && !shown.body.includes('Monday hero'), 'the published site is unchanged until they publish');
  },
  'sites.version.restore.ac2': async ({ h, expect }) => {
    const { site, monday } = await threeDays(h, expect);
    await asKim(h, VIEW_ONLY, async (kim) => {
      const list = await done(expect, kim, S.VersionsList, { projectId: site.id }, 'Kim listing the versions');
      expect.ok(list.versions.length >= 3, 'the list shows');
      forbiddenEach(expect, await call(kim, S.VersionRestore, { projectId: site.id, version: monday }), 'restoring one');
    });
    expect.equal(hero(await getProject(h, expect, site.id)), 'Today hero', 'nothing changes');
  },
  'sites.version.restore.ac3': async ({ h, expect }) => {
    const site = await acmeHome(h, expect);
    const other = await acmeHome(h, expect);
    let last = other.version;
    for (let i = 0; i < 6; i++) last = (await savePage(h, expect, other, firstPage(other).id, { document: web([section(heading(`Other ${i}`))]) })).project.version;
    refused(expect, await call(rest(h, USER), S.VersionRestore, { projectId: site.id, version: last }), 'not_found', "restoring another project's version into 'Acme home'");
    expect.equal((await getProject(h, expect, site.id)).version, site.version, 'nothing changes');
  },
  'sites.version.restore.ac4': async ({ h, expect }) => {
    const { site, monday } = await threeDays(h, expect);
    await done(expect, rest(h, USER), S.VersionRestore, { projectId: site.id, version: monday }, "restoring Monday's version");
    await undo(h, expect, site.id);
    expect.equal(hero(await getProject(h, expect, site.id)), 'Today hero', "the draft returns to today's version");
  },
  'sites.version.restore.ac5': async ({ h, expect }) => {
    const site = await acmeHome(h, expect);
    await savePage(h, expect, site, firstPage(site).id, { document: web([section(heading("Sam's hero"))]) }, USER);
    const samsEdit = await lastEntry(h, site.id);
    await savePage(h, expect, site, firstPage(site).id, { document: web([section(heading("Kim's hero"))]) }, KIM);
    const outcome = await call(rest(h, USER), PL.ActivityUndo, { entryId: samsEdit.id });
    const conflict = outcome.ok ? (outcome.data as { conflicts: unknown[] }).conflicts.length > 0 : outcome.error.code === 'invalid_input' && /conflict|edited|newer/i.test(outcome.error.message);
    expect.ok(conflict, `the undo shows a conflict with Kim's newer edit, got ${JSON.stringify(outcome).slice(0, 300)}`);
    expect.equal(hero(await getProject(h, expect, site.id)), "Kim's hero", 'and changes nothing');
  },
  'sites.version.restore.ac6': async ({ h, expect }) => {
    const site = await acmeHome(h, expect);
    const yesterday = (await savePage(h, expect, site, firstPage(site).id, { document: web([section(heading('Yesterday hero'))]) })).project.version;
    await h.clock.advance(DAY);
    await savePage(h, expect, site, firstPage(site).id, { document: web([section(heading('Today hero'))]) });
    const { grant, driver } = await assistant(h, expect);
    const list = await done(expect, driver, S.VersionsList, { projectId: site.id }, 'the assistant listing the versions');
    expect.ok(list.versions.some((v) => v.version === yesterday), "yesterday's version is listed");
    const restored = await done(expect, driver, S.VersionRestore, { projectId: site.id, version: yesterday }, "the assistant restoring yesterday's");
    expect.equal(hero(restored), 'Yesterday hero', "the draft matches yesterday's");
    await loggedByAssistant(h, expect, site.id, grant.id, USER, 'the restore');
  },
} satisfies Bindings;
