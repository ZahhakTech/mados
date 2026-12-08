// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  PL, S, USER, VIEW_ONLY, asKim, call, data, done, form, forbiddenEach, mentions, offAppHost, open, publishForm, quoteFields, refused, rest, submissions, submit, visitor,
} from './helpers.ts';

const BASE = ['sites.forms.create', 'sites.forms.open', 'sites.submissions.list'];

export const uses: BindingFile['uses'] = {
  'sites.form.embed.ac1': BASE,
  'sites.form.embed.ac2': BASE,
  'sites.form.embed.ac3': BASE,
  'sites.form.embed.ac4': BASE,
  'sites.form.embed.ac5': [...BASE, 'links.create'],
};

const OUTSIDE = 'https://partner-bakery.example/offers';

export default {
  'sites.form.embed.ac1': async ({ h, expect }) => {
    const quote = await publishForm(h, expect, await form(h, expect, 'Quote request', quoteFields()));
    const embed = await done(expect, rest(h, USER), S.FormsEmbedCode, { id: quote.id, mode: 'popup-click' }, 'getting the popup embed code');
    expect.ok(embed.code.includes(new URL(embed.url).host), 'the code opens the hosted form');
    const out = data<{ submissionId: string | null }>(await submit(visitor(h), quote.id, { email: 'cy.embed@example.com' }, { pageUrl: OUTSIDE }), 'a visitor submitting on the other website');
    const saved = (await submissions(h, expect, quote.id)).submissions.find((s) => s.id === out.submissionId);
    expect.equal(saved?.pageUrl, OUTSIDE, "the submission is saved with that page's address as its source");
  },
  'sites.form.embed.ac2': async ({ h, expect }) => {
    const quote = await publishForm(h, expect, await form(h, expect, 'Quote request', quoteFields()));
    await asKim(h, VIEW_ONLY, async (kim) => forbiddenEach(expect, await call(kim, S.FormUpdate, { id: quote.id, open: false }), 'switching the form off'));
    expect.equal(data<{ open: boolean }>(await call(visitor(h), S.FormOpen, { id: quote.id }), 'the form loading').open, true, 'the form stays open');
  },
  'sites.form.embed.ac3': async ({ h, expect }) => {
    const quote = await publishForm(h, expect, await form(h, expect, 'Quote request', quoteFields()));
    await done(expect, rest(h, USER), S.FormUpdate, { id: quote.id, open: false }, 'switching the form off');
    const shown = data<{ open: boolean; closedMessage: string | null }>(await call(visitor(h), S.FormOpen, { id: quote.id, pageUrl: OUTSIDE }), 'the embed loading');
    expect.ok(!shown.open && (shown.closedMessage ?? '').length > 0, 'the embed says the form is closed');
    expect.ok(quote.url !== null && /closed/i.test((await open(h, quote.url)).body), 'and so does the hosted link');
    const message = refused(expect, await submit(visitor(h), quote.id, { email: 'cy.closed@example.com' }, { pageUrl: OUTSIDE }), 'forbidden', 'submitting it');
    mentions(expect, message, ['closed'], 'it is closed');
    expect.equal((await submissions(h, expect, quote.id)).submissions.length, 0, 'nothing is saved');
  },
  'sites.form.embed.ac4': async ({ h, expect }) => {
    const quote = await publishForm(h, expect, await form(h, expect, 'Quote request', quoteFields()));
    const embed = await done(expect, rest(h, USER), S.FormsEmbedCode, { id: quote.id, mode: 'inline' }, 'getting the embed code');
    offAppHost(h, expect, embed.frameOrigin, 'the hosted frame');
    expect.ok(new URL(embed.frameOrigin).host !== new URL(OUTSIDE).host, 'the frame is on its own origin, not the host page\'s');
    const frames = [...embed.code.matchAll(/<iframe[^>]+src=["']([^"']+)["']/gi)].map((m) => m[1] ?? '');
    expect.ok(frames.length > 0 && frames.every((src) => src.startsWith(embed.frameOrigin)), 'the fields sit in our hosted frame');
    expect.ok(!/<input/i.test(embed.code), 'no field is written into the host page, so its scripts cannot reach the answers');
  },
  'sites.form.embed.ac5': async ({ h, expect }) => {
    const quote = await publishForm(h, expect, await form(h, expect, 'Quote request', quoteFields()));
    const made = await done(expect, rest(h, USER), PL.LinkCreate, { kind: 'qr', destination: { formId: quote.id } }, "making a QR code for the form's hosted link");
    const scanned = await open(h, made.link?.qrUrl ?? '');
    expect.ok(scanned.status >= 300 && scanned.status < 400 && scanned.response.headers.get('location') === quote.url, 'scanning it opens the hosted form');
  },
} satisfies Bindings;
