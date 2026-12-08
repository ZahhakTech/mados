// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  KIM, PRICE_SLIDER, S, USER, VIEW_ONLY, acmeHome, asKim, c, call, done, editorDriver, files, firstPage, forbiddenEach, getProject, loggedBy, mentions, open,
  openEditor, pageFile, preview, refused, rest, savePage, section, web,
} from './helpers.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.editor.open', 'sites.pages.update', 'sites.previews.create'];

export const uses: BindingFile['uses'] = {
  'sites.code.editor.ac1': BASE,
  'sites.code.editor.ac2': BASE,
  'sites.code.editor.ac3': BASE,
  'sites.code.editor.ac4': BASE,
};

export default {
  'sites.code.editor.ac1': async ({ h, expect }) => {
    const site = await acmeHome(h, expect);
    await done(expect, rest(h, USER), S.FilesWrite, { projectId: site.id, files: [PRICE_SLIDER] }, 'adding PriceSlider');
    await savePage(h, expect, site, firstPage(site).id, { document: web([section(c('custom/PriceSlider', {}))]) });
    const before = await getProject(h, expect, site.id);
    const editor = await openEditor(h, expect, before);
    const token = editorDriver(h, editor.token);
    const read = await done(expect, token, S.FilesRead, { projectId: site.id }, 'the code editor listing the files');
    expect.ok(['style', 'component', 'page'].every((kind) => read.files.some((f) => f.kind === kind)), 'it lists the style file, components and pages');
    const changed = PRICE_SLIDER.content.replace('Pick a plan', 'Choose your plan');
    const saved = await done(expect, token, S.FilesWrite, { projectId: site.id, files: [{ path: PRICE_SLIDER.path, content: changed }], expectedVersion: read.version }, 'saving the new default text');
    expect.equal(saved.version, before.version + 1, 'the change is a new version');
    expect.ok((await open(h, (await preview(h, expect, before)).url)).body.includes('Choose your plan'), 'the visual editor shows the new text');
    await loggedBy(h, expect, site.id, USER, 'the save');
  },
  'sites.code.editor.ac2': async ({ h, expect }) => {
    const site = await acmeHome(h, expect);
    await asKim(h, VIEW_ONLY, async (kim) => {
      const editor = await done(expect, kim, S.EditorOpen, { projectId: site.id }, 'Kim opening the code editor');
      expect.equal(editor.mode, 'read-only', 'the files open read-only, so saving is not offered');
      expect.done(await call(editorDriver(h, editor.token), S.FilesRead, { projectId: site.id }), 'the files open');
      const page = pageFile(await files(h, expect, site, kim), firstPage(site).id);
      forbiddenEach(expect, await call(editorDriver(h, editor.token), S.FilesWrite, { projectId: site.id, files: [{ path: page.path, content: JSON.stringify(page.json) }] }), 'a save through the code editor');
    });
  },
  'sites.code.editor.ac3': async ({ h, expect }) => {
    const site = await acmeHome(h, expect);
    const editor = await openEditor(h, expect, site);
    const page = pageFile(await files(h, expect, site), firstPage(site).id);
    const broken = `{\n  "format": 1,\n  "kind": "web",\n  "body": [\n    { "type": "heading", "props": { "text": "Hi" } ,,\n  ]\n}`;
    const message = refused(expect, await call(editorDriver(h, editor.token), S.FilesWrite, { projectId: site.id, files: [{ path: page.path, content: broken }] }), 'invalid_input', 'saving a page file with a syntax error', 'files.0');
    mentions(expect, message, ['line'], 'the refusal gives the line');
    expect.equal((await getProject(h, expect, site.id)).version, site.version, 'the last good version stays');
  },
  'sites.code.editor.ac4': async ({ h, expect }) => {
    const site = await acmeHome(h, expect);
    const home = firstPage(site);
    const kims = await openEditor(h, expect, site, KIM, home.id);
    expect.equal(kims.mode, 'edit', 'Kim is changing the home page in the visual editor');
    const sams = await openEditor(h, expect, site, USER, home.id);
    const page = pageFile(await files(h, expect, site), home.id);
    const message = refused(expect, await call(editorDriver(h, sams.token), S.FilesWrite, { projectId: site.id, files: [{ path: page.path, content: JSON.stringify({ ...page.json, body: [section(c('heading', { text: 'Sam' }))] }) }] }), 'invalid_input', "Sam saving the home page file");
    mentions(expect, message, [KIM], 'the conflict names Kim');
    expect.equal((await getProject(h, expect, site.id)).version, site.version, "nothing of Kim's work is overwritten");
  },
} satisfies Bindings;
