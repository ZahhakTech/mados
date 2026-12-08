// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  S, USER, VIEW_ONLY, addressOf, asKim, brandPrimary, call, done, form, forbiddenEach, getProject, mentions, open, placeForm, publish, publishForm, quoteFields, refused,
  rest, siteWith,
} from './helpers.ts';

const BASE = ['sites.forms.create', 'sites.forms.update', 'sites.surveys.create', 'sites.projects.create', 'sites.pages.update', 'sites.projects.publish', 'sites.styles.update', 'sites.forms.embed-code'];

export const uses: BindingFile['uses'] = {
  'sites.form.theme.ac1': BASE,
  'sites.form.theme.ac2': BASE,
  'sites.form.theme.ac3': BASE,
  'sites.form.theme.ac4': BASE,
  'sites.form.theme.ac5': BASE,
};

const hosted = async (h: Parameters<typeof rest>[0], url: string | null) => (await open(h, url ?? '')).body.toLowerCase();

export default {
  'sites.form.theme.ac2': async ({ h, expect }) => {
    const theme = await done(expect, rest(h, USER), S.FormThemeSave, { name: `Dark rounded ${Date.now()}`, tokens: { 'button.colour': '#3355ff' } }, "saving 'Dark rounded'");
    await asKim(h, VIEW_ONLY, async (kim) => forbiddenEach(expect, await call(kim, S.FormThemeSave, { id: theme.id, name: theme.name, tokens: { 'button.colour': '#000000' } }), 'changing the theme'));
  },
  'sites.form.theme.ac3': async ({ h, expect }) => {
    const quote = await form(h, expect, 'Quote request', quoteFields(), { css: '.field { border-radius: 8px; }' });
    const message = refused(expect, await call(rest(h, USER), S.FormUpdate, { id: quote.id, css: '.field { border-radius: 8px;\n  color: ;; }}' }), 'invalid_input', 'custom CSS with a syntax error', 'css');
    mentions(expect, message, ['line'], 'with the line of the error');
    expect.equal((await done(expect, rest(h, USER), S.FormGet, { id: quote.id }, 'reading the form')).css, '.field { border-radius: 8px; }', 'the old CSS stays');
  },
  'sites.form.theme.ac5': async ({ h, expect }) => {
    const css = 'body { background: #ff00ff; }';
    const quote = await publishForm(h, expect, await form(h, expect, 'Quote request', quoteFields(), { css }));
    const embed = await done(expect, rest(h, USER), S.FormsEmbedCode, { id: quote.id, mode: 'inline' }, 'getting the embed code');
    expect.ok(!embed.code.includes('#ff00ff') && !/<style/i.test(embed.code), 'nothing of the rule reaches the host page');
    expect.ok((await hosted(h, quote.url)).includes('#ff00ff'), 'the rule changes only the form, inside its frame');
  },
  'sites.form.theme.ac1': async ({ h, expect }) => {
    const quote = await publishForm(h, expect, await form(h, expect, 'Quote request', quoteFields()));
    const feedback = await publishForm(h, expect, await done(expect, rest(h, USER), S.SurveyCreate, { name: `Feedback ${Date.now()}`, fields: [{ key: 'q1', label: 'How did we do?', type: 'text' }] }, "the survey 'Feedback'"));
    const theme = await done(expect, rest(h, USER), S.FormThemeSave, { name: `Dark rounded ${Date.now()}`, tokens: { 'colour.background': '#111111', 'button.colour': '#3355ff' } }, "saving 'Dark rounded'");
    for (const f of [quote, feedback]) await done(expect, rest(h, USER), S.FormUpdate, { id: f.id, themeId: theme.id, publish: true }, `applying it to '${f.name}'`);
    await done(expect, rest(h, USER), S.FormThemeSave, { id: theme.id, name: theme.name, tokens: { ...theme.tokens, 'button.colour': '#ff5533' } }, 'changing its button colour');
    for (const f of [quote, feedback]) expect.ok((await hosted(h, f.url)).includes('#ff5533'), `'${f.name}' shows the new button colour`);
  },
  'sites.form.theme.ac4': async ({ h, expect }) => {
    const quote = await publishForm(h, expect, await form(h, expect, 'Quote request', quoteFields()));
    let site = await placeForm(h, expect, await siteWith(h, expect, 'Acme home', ['/']), quote.id);
    await done(expect, rest(h, USER), S.StylesUpdate, { projectId: site.id, tokens: { 'colour.primary': '#aa3300' } }, "changing the site's primary colour");
    site = await getProject(h, expect, site.id);
    const live = await publish(h, expect, site);
    const frame = /<iframe[^>]+src=["']([^"']+)["']/i.exec((await open(h, addressOf(live))).body)?.[1];
    if (!frame) throw new Error('the page frames no form');
    expect.ok((await hosted(h, frame)).includes('#aa3300'), 'the form on that page takes the new colour');
    const alone = await hosted(h, quote.url);
    expect.ok(!alone.includes('#aa3300') && alone.includes(await brandPrimary(h, expect)), "the same form on its hosted link keeps the Brand's colour");
  },
} satisfies Bindings;
