// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { scopedKey } from '../_support/platform.ts';
import {
  MISSING, PRICE_SLIDER, S, USER, VIEW_ONLY, acmeHome, assistant, c, call, done, files, firstPage, getProject, heading, loggedByAssistant, mentions, offAppHost,
  open, openEditor, pageFile, preview, refused, rest, sameRefusal, section, texts, undo, withRole, type Project,
} from './helpers.ts';

const BASE = ['sites.projects.create', 'sites.projects.get'];

export const uses: BindingFile['uses'] = {
  'sites.page.agent-edit.ac1': [...BASE, 'grants.create', 'sites.editor.open'],
  'sites.page.agent-edit.ac2': [...BASE, 'grants.create'],
  'sites.page.agent-edit.ac3': [...BASE, 'grants.create'],
  'sites.page.agent-edit.ac4': [...BASE, 'keys.create'],
  'sites.page.agent-edit.ac5': BASE,
  'sites.page.agent-edit.ac6': [...BASE, 'grants.create', 'sites.editor.open', 'sites.previews.create'],
  'sites.page.agent-edit.ac7': [...BASE, 'grants.create', 'activity-log.undo'],
};

async function heroChange(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], site: Project, driver: Parameters<typeof call>[0]) {
  const read = await files(h, expect, site, driver);
  const hero = pageFile(read, firstPage(site).id);
  const json = { ...hero.json, body: [section(heading('Plumbing you can trust')), c('custom/PriceSlider', { title: 'Plans', colour: '#123456' })] };
  return done(expect, driver, S.FilesWrite, { projectId: site.id, files: [{ path: hero.path, content: JSON.stringify(json) }, PRICE_SLIDER], expectedVersion: read.version }, 'the assistant writing the hero and PriceSlider');
}

export default {
  'sites.page.agent-edit.ac1': async ({ h, expect }) => {
    const site = await acmeHome(h, expect);
    const { grant, driver } = await assistant(h, expect);
    const written = await heroChange(h, expect, site, driver);
    expect.equal(written.version, site.version + 1, 'both save as one version');
    const editor = await openEditor(h, expect, site);
    const slider = editor.parts.find((p) => p.type === 'custom/PriceSlider');
    expect.ok(slider !== undefined && slider.custom && !slider.editable, "'PriceSlider' shows as one block");
    expect.equal([...(slider?.controls ?? [])].sort(), ['colour', 'title'], 'with title and colour controls');
    expect.ok(editor.parts.filter((p) => !p.custom).every((p) => p.editable), 'the library parts show as editable');
    await loggedByAssistant(h, expect, site.id, grant.id, USER, 'the write');
  },
  'sites.page.agent-edit.ac2': async ({ h, expect }) => {
    const site = await acmeHome(h, expect);
    await withRole(h, USER, VIEW_ONLY, async () => {
      const { driver } = await assistant(h, expect);
      const read = await files(h, expect, site, driver);
      const hero = pageFile(read, firstPage(site).id);
      const message = refused(expect, await call(driver, S.FilesWrite, { projectId: site.id, files: [{ path: hero.path, content: JSON.stringify({ ...hero.json, body: [section(heading('Changed'))] }) }] }), 'forbidden', 'the assistant writing a page file');
      mentions(expect, message, ['edit'], 'the refusal names the missing edit right');
    });
    expect.equal((await getProject(h, expect, site.id)).version, site.version, 'nothing changes');
  },
  'sites.page.agent-edit.ac3': async ({ h, expect }) => {
    const site = await acmeHome(h, expect);
    const { driver } = await assistant(h, expect);
    const read = await files(h, expect, site, driver);
    const hero = pageFile(read, firstPage(site).id);
    const bad = { ...hero.json, body: [c('Carousel3D', { slides: 3 }), c('heading', { text: 42 })] };
    const outcome = await call(driver, S.FilesWrite, { projectId: site.id, files: [{ path: hero.path, content: JSON.stringify(bad) }] });
    const message = refused(expect, outcome, 'invalid_input', 'writing a page file with two faults', 'files.0');
    expect.ok(!outcome.ok && (outcome.error.fields ?? []).length >= 2, `each problem is listed, got ${JSON.stringify(outcome)}`);
    mentions(expect, message, ['Carousel3D'], 'the unknown component is named');
    expect.equal((await getProject(h, expect, site.id)).version, site.version, 'the last good version stays');
  },
  'sites.page.agent-edit.ac4': async ({ h, expect }) => {
    const site = await acmeHome(h, expect);
    const key = await scopedKey(h, expect, { sites: ['view', 'edit'] }, { subAccount: 'Birch' });
    const write = (projectId: string) => call(key.driver, S.FilesWrite, { projectId, files: [{ path: `pages/${firstPage(site).id}.json`, content: '{}' }] });
    sameRefusal(expect, await write(site.id), await write(MISSING), "Birch's key writing a page file of Acme's 'Acme home'");
    expect.equal((await getProject(h, expect, site.id)).version, site.version, 'nothing changes in Acme');
  },
  'sites.page.agent-edit.ac5': async ({ h, expect }) => {
    const site = await acmeHome(h, expect);
    const agent = h.liveAgent('Acme');
    expect.ok(!agent.agent.tools.some((t) => t.startsWith('sites.')), `the agent has no site tools, it has ${agent.agent.tools.join(', ')}`);
    const outcome = await call(agent.driver('internal'), S.FilesWrite, { projectId: site.id, files: [{ path: `pages/${firstPage(site).id}.json`, content: '{}' }] });
    expect.ok(!outcome.ok, 'a site write as the agent is refused');
    expect.equal((await getProject(h, expect, site.id)).version, site.version, 'nothing changes');
  },
  'sites.page.agent-edit.ac6': async ({ h, expect }) => {
    const site = await acmeHome(h, expect);
    const { driver } = await assistant(h, expect);
    await heroChange(h, expect, site, driver);
    const editor = await openEditor(h, expect, site);
    offAppHost(h, expect, editor.url, 'the editor');
    const link = await preview(h, expect, site);
    offAppHost(h, expect, link.url, 'the preview');
    expect.ok(new URL(editor.url).host !== new URL(link.url).host, 'the editor and the preview are on hosts of their own');
    const shown = await open(h, link.url);
    expect.ok(shown.body.includes('price-slider'), 'the component runs in the sandboxed preview');
    expect.ok(/sandbox/i.test(shown.response.headers.get('content-security-policy') ?? ''), 'which is sandboxed');
    for (const brand of h.world.brands) {
      const app = await open(h, `https://${brand.host}/`);
      expect.ok(!app.body.includes('price-slider') && !app.body.includes('PriceSlider'), `the app on ${brand.host} loads none of its code`);
    }
  },
  'sites.page.agent-edit.ac7': async ({ h, expect }) => {
    const site = await acmeHome(h, expect);
    const before = texts(firstPage(site).document.body);
    const { driver } = await assistant(h, expect);
    await heroChange(h, expect, site, driver);
    await undo(h, expect, site.id);
    const now = await getProject(h, expect, site.id);
    expect.equal(texts(firstPage(now).document.body), before, 'the page files return to the previous version');
    expect.ok(!JSON.stringify(now.pages).includes('PriceSlider'), "and 'PriceSlider' is gone from the page");
  },
} satisfies Bindings;
