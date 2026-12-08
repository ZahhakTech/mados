// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ADMIN, BIRCH_ADMIN, HOUR, M, MINUTE, SAM, asLacking, call, connectSite, done, now, pass, refused, rest, undoLast } from './helpers.ts';
import { OverviewGet, QrCreate, QrDelete, QrList, QrRender, QrUpdate, person } from './support-b.ts';

const LINK = ['review-sources.list', 'review-sources.connect', 'review-pages.publish', 'review-pages.get'];

export const uses: BindingFile['uses'] = {
  'reputation.review-qr.ac1': LINK,
  'reputation.review-qr.ac2': [...LINK, 'reputation.overview.get'],
  'reputation.review-qr.ac3': LINK,
  'reputation.review-qr.ac4': [],
  'reputation.review-qr.ac5': [],
  'reputation.review-qr.ac6': [...LINK, 'activity-log.undo'],
  'reputation.review-qr.ac7': LINK,
};

async function reviewLink(h: Harness, expect: Expect): Promise<string> {
  const { sources } = await done(expect, rest(h, ADMIN), M.SourceList, { status: 'connected' }, 'listing connected review sites');
  if (sources.length === 0) await connectSite(h, expect, { name: 'Acme on Fake Reviews' });
  await done(expect, rest(h, ADMIN), M.PagePublish, {}, 'publishing the review page');
  const page = await done(expect, rest(h, SAM), M.PageGet, {}, 'reading the review page');
  expect.equal(page.status, 'published', 'Acme has a review link');
  return page.url;
}

async function scan(h: Harness, qrUrl: string): Promise<string | null> {
  const answer = await person(h).fetch(qrUrl, { method: 'GET', redirect: 'manual' });
  return answer.status >= 300 && answer.status < 400 ? answer.headers.get('location') : null;
}

async function listed(h: Harness, expect: Expect, id: string, period: { from?: string; to?: string } = {}) {
  return (await done(expect, rest(h, SAM), QrList, period, 'listing the review QR codes')).codes.find((c) => c.id === id);
}

const count = async (h: Harness, expect: Expect) => (await done(expect, rest(h, SAM), QrList, {}, 'listing the review QR codes')).codes.length;

export default {
  'reputation.review-qr.ac1': async ({ h, expect }) => {
    const link = await reviewLink(h, expect);
    const code = await done(expect, rest(h, SAM), QrCreate, { name: 'Front desk' }, "making a QR code named 'Front desk'");
    const shown = await listed(h, expect, code.id);
    expect.equal(shown?.name, 'Front desk', 'it lists');
    const picture = await done(expect, rest(h, SAM), QrRender, { id: code.id, format: 'svg' }, 'drawing its picture');
    expect.ok(picture.contentType.includes('svg') && Buffer.from(picture.contentBase64, 'base64').toString('utf8').includes('<svg'), `with its picture (${picture.contentType})`);
    expect.equal(picture.encodes, code.qrUrl, 'which holds the code');
    expect.equal(await scan(h, code.qrUrl), link, 'scanning it opens the review link');
  },

  'reputation.review-qr.ac2': async ({ h, expect }) => {
    await reviewLink(h, expect);
    const code = await done(expect, rest(h, SAM), QrCreate, { name: 'Front desk' }, "making the 'Front desk' code");
    const period = { from: new Date(now(h) - HOUR).toISOString(), to: new Date(now(h) + HOUR).toISOString() };
    const before = (await done(expect, rest(h, SAM), OverviewGet, period, 'reading the overview')).qrScans;
    await scan(h, code.qrUrl);
    await scan(h, code.qrUrl);
    const after = (await done(expect, rest(h, SAM), OverviewGet, period, 'reading the overview again')).qrScans;
    expect.equal(after - before, 2, `the overview counts 2 more scans (${before} then ${after})`);
    expect.equal((await listed(h, expect, code.id, period))?.scans, 2, "2 scans for 'Front desk'");
  },

  'reputation.review-qr.ac3': async ({ h, expect }) => {
    const link = await reviewLink(h, expect);
    const code = await done(expect, rest(h, SAM), QrCreate, { name: 'Front desk' }, "making the 'Front desk' code");
    expect.equal(await scan(h, code.qrUrl), link, 'it opened the review link before');
    await done(expect, rest(h, SAM), QrDelete, { id: code.id }, 'Sam deleting it');
    const went = await scan(h, code.qrUrl);
    expect.ok(went !== link, `scanning it does not open the review link (${went ?? 'nowhere'})`);
  },

  'reputation.review-qr.ac4': async ({ h, expect }) => {
    const before = await count(h, expect);
    refused(expect, await call(rest(h, SAM), QrCreate, { name: '' }), 'invalid_input', 'making a code with no name', 'name');
    expect.equal(await count(h, expect), before, 'nothing is made');
  },

  'reputation.review-qr.ac5': async ({ h, expect }) => {
    const before = await count(h, expect);
    await asLacking(h, 'reputation', ['create'], async (d) => refused(expect, await call(d, QrCreate, { name: 'Front desk' }), 'forbidden', 'making a QR code'));
    expect.equal(await count(h, expect), before, 'nothing is made');
  },

  'reputation.review-qr.ac6': async ({ h, expect }) => {
    const link = await reviewLink(h, expect);
    const code = await done(expect, rest(h, SAM), QrCreate, { name: 'Front desk' }, "making the 'Front desk' code");
    await done(expect, rest(h, SAM), QrDelete, { id: code.id }, 'Sam deleting it');
    await pass(h, MINUTE);
    await undoLast(h, expect, rest(h, SAM), code.id, 'undoing the delete');
    expect.equal((await listed(h, expect, code.id))?.name, 'Front desk', 'it is back');
    expect.equal(await scan(h, code.qrUrl), link, 'scanning it opens the review link again');
  },

  'reputation.review-qr.ac7': async ({ h, expect }) => {
    await reviewLink(h, expect);
    const code = await done(expect, rest(h, SAM), QrCreate, { name: 'Front desk' }, "making Acme's 'Front desk' code");
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), QrUpdate, { id: code.id, name: 'Birch counter' }), 'not_found', "Birch's Admin renaming Acme's code by id");
    expect.equal((await listed(h, expect, code.id))?.name, 'Front desk', 'it is unchanged');
  },
} satisfies Bindings;
