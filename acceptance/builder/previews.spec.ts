// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { lacking } from '../_support/platform.ts';
import type { In } from '../contracts/shared.ts';
import { BIRCH_ADMIN, MISSING, ada, call, done, forbidden, refused, rest, sameRefusal, withRole } from '../_support/crm.ts';
import { B, HOSTILE_HTML, c, invoiceLayout, noCookie, offAppHost, openUrl, save, welcome, type Project } from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'builder.preview.link.ac1': ['contacts.create'],
  'builder.preview.link.ac5': ['contacts.create'],
};

async function preview(h: Harness, expect: Expect, project: Project, input: Partial<In<typeof B.PreviewCreate>> = {}) {
  return done(expect, rest(h, 'Sam'), B.PreviewCreate, { projectId: project.id, ...input }, `previewing '${project.name}'`);
}

function shortLived(expect: Expect, expiresAt: string, what: string): void {
  const life = (Date.parse(expiresAt) - Date.now()) / 1000;
  expect.ok(life > 0 && life <= B.PREVIEW_LINK_MAX_SECONDS, `${what}: the link expires within 15 minutes (${Math.round(life)}s)`);
}

function tampered(url: string): string {
  const runs = [...url.matchAll(/[A-Za-z0-9_-]{16,}/g)];
  const token = runs.sort((a, b) => b[0].length - a[0].length)[0];
  if (!token || token.index === undefined) throw new Error(`no token in ${url}`);
  const at = token.index + Math.floor(token[0].length / 2);
  const swap = url[at] === 'A' ? 'B' : 'A';
  return `${url.slice(0, at)}${swap}${url.slice(at + 1)}`;
}

export default {
  'builder.preview.link.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const made = await welcome(h, expect);
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const link = await done(expect, d, B.PreviewCreate, { projectId: made.id, contactId: a.id, device: 'mobile', mode: 'dark' }, `previewing 'Welcome' over ${d.surface}`);
      offAppHost(h, expect, link.url, 'the preview');
      shortLived(expect, link.expiresAt, 'the preview');
      const { response, body } = await openUrl(h, link.url);
      expect.equal(response.status, 200, 'the preview opens');
      expect.ok((response.headers.get('content-type') ?? '').startsWith('text/html'), 'as HTML');
      expect.ok(body.includes('Welcome Ada'), "it shows 'Welcome Ada'");
    }
  },
  'builder.preview.link.ac2': async ({ h, expect }) => {
    const made = await save(h, expect, 'email', 'Promo', [c('heading', { text: 'Spring' }), c('html', { html: HOSTILE_HTML })]);
    const link = await preview(h, expect, made);
    const { response, body } = await openUrl(h, link.url);
    expect.equal(response.status, 200, 'the preview opens');
    expect.ok(body.includes('Spring offer'), 'it shows the email');
    noCookie(expect, response, 'the preview');
    const policy = response.headers.get('content-security-policy') ?? '';
    const sandbox = policy.split(';').map((part) => part.trim()).find((part) => part === 'sandbox' || part.startsWith('sandbox '));
    expect.ok(sandbox !== undefined && !sandbox.includes('allow-scripts'), `no script may run: ${policy}`);
    expect.ok(/noindex/i.test(response.headers.get('x-robots-tag') ?? ''), 'search engines are asked not to index it');
  },
  'builder.preview.link.ac3': async ({ h, expect }) => {
    const layout = await invoiceLayout(h, expect);
    const link = await preview(h, expect, layout);
    offAppHost(h, expect, link.url, 'the preview');
    const response = await h.fetch(link.url, { method: 'GET', headers: {} });
    expect.equal(response.status, 200, 'the preview opens');
    expect.ok((response.headers.get('content-type') ?? '').startsWith('application/pdf'), 'as a PDF');
    expect.equal(Buffer.from(await response.arrayBuffer()).subarray(0, 5).toString('latin1'), '%PDF-', 'its bytes are a PDF');
  },
  'builder.preview.link.ac4': async ({ h, expect }) => {
    const made = await welcome(h, expect);
    refused(expect, await call(rest(h, 'Sam'), B.PreviewCreate, { projectId: made.id, page: 'pricing' }), 'invalid_input', "previewing the page 'pricing'", 'page');
  },
  'builder.preview.link.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const made = await welcome(h, expect);
    const link = await preview(h, expect, made, { contactId: a.id });
    expect.ok((await openUrl(h, link.url)).body.includes('Welcome Ada'), 'the real link shows the email');
    const changed = await openUrl(h, tampered(link.url));
    expect.ok(changed.response.status >= 400 && !changed.body.includes('Welcome'), `a changed token shows nothing of the email (${changed.response.status})`);
    if (!h.engine) throw new Error('the acceptance harness boots with the engine, whose clock moves');
    await h.engine.advance((B.PREVIEW_LINK_MAX_SECONDS + 60) * 1000);
    const late = await openUrl(h, link.url);
    expect.ok(late.response.status >= 400 && !late.body.includes('Welcome'), `the expired link shows nothing of the email (${late.response.status})`);
  },
  'builder.preview.link.ac6': async ({ h, expect }) => {
    const made = await welcome(h, expect);
    await withRole(h, 'Kim', lacking('builder', ['view']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, B.PreviewCreate, { projectId: made.id }), `previewing 'Welcome' over ${d.surface}`);
    });
  },
  'builder.preview.link.ac7': async ({ h, expect }) => {
    const made = await welcome(h, expect);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    sameRefusal(expect, await call(birch, B.PreviewCreate, { projectId: made.id }), await call(birch, B.PreviewCreate, { projectId: MISSING }), "the Admin of Birch previewing Acme's 'Welcome'");
  },
} satisfies Bindings;
