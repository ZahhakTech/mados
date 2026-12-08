// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  BIRCH_ADMIN, MISSING, S, USER, VIEW_ONLY, acmeHome, addressOf, asKim, c, call, done, entryCount, firstPage, forbiddenEach, getProject, heading, open, preview,
  publish, refused, rest, sameRefusal, savePage, section, springSale, text, texts, web, type Project,
} from './helpers.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.pages.update', 'sites.previews.create'];

export const uses: BindingFile['uses'] = {
  'sites.block.global.ac1': BASE,
  'sites.block.global.ac2': BASE,
  'sites.block.global.ac3': BASE,
  'sites.block.global.ac4': BASE,
  'sites.block.global.ac5': [...BASE, 'sites.projects.publish'],
  'sites.block.global.ac6': [...BASE, 'sites.projects.create'],
};

const footer = (phone: string) => c('section', { role: 'footer' }, [text(`Call us on ${phone}`)]);

async function sharedFooter(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0]) {
  const home = await acmeHome(h, expect);
  await savePage(h, expect, home, firstPage(home).id, { document: web([section(heading('Welcome')), footer('+1 202 555 0100')]) });
  const block = await done(expect, rest(h, USER), S.BlockSave, { projectId: home.id, pageId: firstPage(home).id, path: 'body.1', name: 'Acme footer', kind: 'global' }, "saving 'Acme footer'");
  const sale = await springSale(h, expect);
  await savePage(h, expect, sale, firstPage(sale).id, { document: web([section(heading('Spring sale')), c('block', { blockId: block.id })]) });
  return { home: await getProject(h, expect, home.id), sale: await getProject(h, expect, sale.id), block };
}

const draftShows = async (h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], p: Project, words: string) => (await open(h, (await preview(h, expect, p)).url)).body.includes(words);

export default {
  'sites.block.global.ac1': async ({ h, expect }) => {
    const { home, sale, block } = await sharedFooter(h, expect);
    const usage = await done(expect, rest(h, USER), S.BlocksUsage, { id: block.id }, 'where the footer is used');
    expect.equal(usage.uses.map((u) => u.projectId).sort(), [home.id, sale.id].sort(), 'the editor lists both projects before the save');
    const before = await entryCount(h, block.id);
    const changed = await done(expect, rest(h, USER), S.BlockUpdate, { id: block.id, component: footer('+1 202 555 0199') }, 'changing the phone number');
    expect.equal(changed.affected.map((u) => u.projectId).sort(), [home.id, sale.id].sort(), 'the change names both projects');
    for (const p of [home, sale]) expect.ok(await draftShows(h, expect, p, '+1 202 555 0199'), `'${p.name}' shows the new number`);
    expect.equal(await entryCount(h, block.id), before + 1, 'one Activity log entry records the change');
  },
  'sites.block.global.ac2': async ({ h, expect }) => {
    const home = await acmeHome(h, expect);
    await savePage(h, expect, home, firstPage(home).id, { document: web([section(text('Great service, said Ada'))]) });
    const block = await done(expect, rest(h, USER), S.BlockSave, { projectId: home.id, pageId: firstPage(home).id, path: 'body.0', name: 'Testimonials', kind: 'saved' }, "saving 'Testimonials'");
    const a = await springSale(h, expect);
    const b = await springSale(h, expect);
    for (const p of [a, b]) await savePage(h, expect, p, firstPage(p).id, { document: web([c('block', { blockId: block.id })]) });
    const saved = await getProject(h, expect, a.id);
    expect.ok(texts(firstPage(saved).document.body).includes('Great service, said Ada'), 'the saved block is copied into the page');
    await savePage(h, expect, saved, firstPage(saved).id, { document: web([section(text('Great service, said Bob'))]) });
    expect.ok(texts(firstPage(await getProject(h, expect, b.id)).document.body).includes('Great service, said Ada'), 'only that page changes');
  },
  'sites.block.global.ac3': async ({ h, expect }) => {
    const home = await acmeHome(h, expect);
    await savePage(h, expect, home, firstPage(home).id, { document: web([section(heading('Header'))]) });
    await asKim(h, VIEW_ONLY, async (kim) => {
      forbiddenEach(expect, await call(kim, S.BlockSave, { projectId: home.id, pageId: firstPage(home).id, path: 'body.0', name: 'Acme header', kind: 'global' }), 'saving the header as a global section');
    });
  },
  'sites.block.global.ac4': async ({ h, expect }) => {
    const { block } = await sharedFooter(h, expect);
    refused(expect, await call(rest(h, USER), S.BlockUpdate, { id: block.id, delete: true }), 'invalid_input', "deleting 'Acme footer' while it is used", 'delete');
    expect.equal((await done(expect, rest(h, USER), S.BlocksUsage, { id: block.id }, 'where it is used')).uses.length, 2, 'nothing changes');
  },
  'sites.block.global.ac5': async ({ h, expect }) => {
    const { home, sale, block } = await sharedFooter(h, expect);
    const liveHome = await publish(h, expect, home);
    const liveSale = await publish(h, expect, sale);
    const changed = await done(expect, rest(h, USER), S.BlockUpdate, { id: block.id, component: footer('+1 202 555 0177') }, 'changing the footer');
    await done(expect, rest(h, USER), S.ProjectPublish, { ids: changed.affected.map((u) => u.projectId) }, 'republishing the affected projects in one step');
    for (const live of [liveHome, liveSale]) expect.ok((await open(h, addressOf(live))).body.includes('+1 202 555 0177'), `published '${live.name}' shows the new footer`);
  },
  'sites.block.global.ac6': async ({ h, expect }) => {
    const { block } = await sharedFooter(h, expect);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const page = await done(expect, birch, S.ProjectCreate, { type: 'website', name: `Birch site ${Date.now()}` }, 'a Birch website');
    const add = (blockId: string) => call(birch, S.PageUpdate, { projectId: page.id, pageId: firstPage(page).id, document: web([c('block', { blockId })]) });
    sameRefusal(expect, await add(block.id), await add(MISSING), "adding Acme's footer to a Birch page");
    expect.equal((await done(expect, rest(h, USER), S.BlocksUsage, { id: block.id }, 'where it is used')).uses.length, 2, 'nothing changes');
  },
} satisfies Bindings;
