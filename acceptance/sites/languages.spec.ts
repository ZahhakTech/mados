// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  S, USER, VIEW_ONLY, addressOf, asKim, assistant, call, done, firstPage, forbiddenEach, getProject, heading, loggedByAssistant, mentions, open, pageOf, publish,
  refused, rest, savePage, section, siteWith, text, web,
} from './helpers.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.pages.create', 'sites.projects.publish'];

export const uses: BindingFile['uses'] = {
  'sites.page.translate.ac1': BASE,
  'sites.page.translate.ac2': BASE,
  'sites.page.translate.ac3': BASE,
  'sites.page.translate.ac4': BASE,
  'sites.page.translate.ac5': [...BASE, 'grants.create', 'sites.files.write'],
};

export default {
  'sites.page.translate.ac1': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/']);
    await savePage(h, expect, site, firstPage(site).id, { document: web([section(heading('Fresh bread every morning'))]) });
    await done(expect, rest(h, USER), S.LanguagesAdd, { projectId: site.id, language: 'fr' }, 'adding fr');
    await savePage(h, expect, site, firstPage(site).id, { language: 'fr', document: web([section(heading('Du pain frais chaque matin'))]) });
    const live = await publish(h, expect, await getProject(h, expect, site.id));
    const fr = await open(h, addressOf(live, '/fr/'));
    const en = await open(h, addressOf(live, '/'));
    expect.ok(fr.status === 200 && fr.body.includes('Du pain frais chaque matin'), '/fr/ serves the translated text');
    expect.ok(/<section/i.test(fr.body) && /<section/i.test(en.body), 'in the same layout');
    for (const [shown, what] of [[fr, '/fr/'], [en, '/']] as const) {
      expect.ok(/hreflang=["']fr["']/i.test(shown.body) && /hreflang=["'](en|x-default)["']/i.test(shown.body), `${what} names its other language for search engines`);
      expect.ok(shown.body.includes('href="/fr/') || shown.body.includes(`${new URL(addressOf(live, '/fr/')).pathname}`), `${what}'s switcher links the other language`);
    }
  },
  'sites.page.translate.ac2': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/']);
    await asKim(h, VIEW_ONLY, async (kim) => forbiddenEach(expect, await call(kim, S.LanguagesAdd, { projectId: site.id, language: 'fr' }), 'adding a language'));
    expect.equal((await getProject(h, expect, site.id)).languages.others, [], 'nothing changes');
  },
  'sites.page.translate.ac3': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/']);
    const message = refused(expect, await call(rest(h, USER), S.LanguagesAdd, { projectId: site.id, language: 'xx' }), 'invalid_input', 'adding the code xx', 'language');
    mentions(expect, message, ['fr', 'de'], 'the refusal lists the supported codes');
  },
  'sites.page.translate.ac4': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/', '/pricing']);
    await savePage(h, expect, site, pageOf(site, '/pricing').id, { document: web([section(heading('Our prices'), text('From 49 a month'))]) });
    await done(expect, rest(h, USER), S.LanguagesAdd, { projectId: site.id, language: 'fr' }, 'adding fr');
    await savePage(h, expect, site, firstPage(site).id, { language: 'fr', document: web([section(heading('Bienvenue'))]) });
    const now = await getProject(h, expect, site.id);
    const live = await publish(h, expect, now);
    const shown = await open(h, addressOf(live, '/fr/pricing'));
    expect.ok(shown.status === 200 && shown.body.includes('Our prices'), "the default language's text shows");
    expect.ok(!pageOf(now, '/pricing').translated.includes('fr'), 'the editor lists /fr/pricing as untranslated');
  },
  'sites.page.translate.ac5': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', ['/']);
    await done(expect, rest(h, USER), S.LanguagesAdd, { projectId: site.id, language: 'fr' }, 'adding fr');
    const { grant, driver } = await assistant(h, expect);
    const home = firstPage(site);
    await done(expect, driver, S.FilesWrite, { projectId: site.id, files: [{ path: `content/fr/${home.id}.json`, content: JSON.stringify({ format: 1, kind: 'web', body: [section(heading('Bonjour de Acme'))] }) }] }, 'the assistant writing the fr content file');
    await loggedByAssistant(h, expect, site.id, grant.id, USER, 'the write');
    const live = await publish(h, expect, await getProject(h, expect, site.id));
    expect.ok((await open(h, addressOf(live, '/fr/'))).body.includes('Bonjour de Acme'), 'after publishing, /fr/ shows its text');
  },
} satisfies Bindings;
