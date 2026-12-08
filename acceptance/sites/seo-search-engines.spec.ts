// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { In } from '../contracts/shared.ts';
import {
  ADMIN, BIRCH_ADMIN, addressOf, asKim, call, done, forbiddenEach, getProject, open, pageOf, project, publish, refused, rest, siteWith, undoAction, without, type Project,
} from './helpers.ts';
import { PageSeoUpdate, SeoSettingsGet, SeoSettingsUpdate, heardMark, hostOf, indexNowAnswers, indexNowPosts, metas, usageCount } from './seo-support.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.pages.create', 'sites.seo.files.get'];

export const uses: BindingFile['uses'] = {
  'sites.seo.search-engines.ac1': BASE,
  'sites.seo.search-engines.ac2': BASE,
  'sites.seo.search-engines.ac3': [...BASE, 'sites.pages.update', 'sites.seo.indexnow.send'],
  'sites.seo.search-engines.ac4': [...BASE, 'sites.seo.indexnow.send'],
  'sites.seo.search-engines.ac5': [...BASE, 'sites.seo.indexnow.send', 'wallet.usage.list'],
  'sites.seo.search-engines.ac6': [...BASE, 'activity-log.undo'],
  'sites.seo.search-engines.ac7': BASE,
  'sites.seo.search-engines.ac8': [...BASE, 'sites.seo.indexnow.send'],
};

type H = Parameters<typeof rest>[0];
type E = Parameters<typeof done>[0];

const GOOGLE_CODE = 'p4Kq9Xv2Lm7Rt8Ws1Yz0Ab3Cd6Ef5GhJk';
const GOOGLE_TAG = `<meta name="google-site-verification" content="${GOOGLE_CODE}" />`;
const BING_CODE = '8D1F0C7A2B9E4F6A3C5D7E9F1A2B3C4D';
const PATHS = ['/', '/services', '/pricing'];

const settings = (h: H, expect: E, site: Project, input: Omit<In<typeof SeoSettingsUpdate>, 'projectId'>, what: string, who = ADMIN) =>
  done(expect, rest(h, who), SeoSettingsUpdate, { projectId: site.id, ...input }, what);

async function publishSettled(h: H, expect: E, site: Project, who = ADMIN, subAccount = 'Acme') {
  const live = await publish(h, expect, await getProject(h, expect, site.id, who, subAccount), who, rest(h, who, subAccount));
  await h.engine?.settle();
  return live;
}

async function codesOn(h: H, live: Project & { live: NonNullable<Project['live']> }, paths: readonly string[]) {
  const out: { path: string; google: string[]; bing: string[] }[] = [];
  for (const path of paths) {
    const html = (await open(h, addressOf(live, path))).body;
    out.push({ path, google: metas(html, 'google-site-verification'), bing: metas(html, 'msvalidate.01') });
  }
  return out;
}

export default {
  'sites.seo.search-engines.ac1': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', PATHS, ADMIN);
    await publish(h, expect, site, ADMIN);
    const saved = await settings(h, expect, site, { verification: { google: GOOGLE_TAG, bing: BING_CODE } }, "pasting Google's whole tag and Bing's bare code");
    expect.equal(saved.verification, { google: GOOGLE_CODE, bing: BING_CODE }, 'each is kept as its code');
    const live = await publishSettled(h, expect, site);
    for (const page of await codesOn(h, live, PATHS)) expect.equal([page.google, page.bing], [[GOOGLE_CODE], [BING_CODE]], `${page.path} carries both codes`);
  },
  'sites.seo.search-engines.ac2': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', PATHS, ADMIN);
    const before = await getProject(h, expect, site.id, ADMIN);
    refused(expect, await call(rest(h, ADMIN), SeoSettingsUpdate, { projectId: site.id, verification: { google: 'p4Kq9Xv2"><script>alert(document.cookie)</script>' } }), 'invalid_input', 'a code holding a quote and a tag', 'verification.google');
    expect.equal((await done(expect, rest(h, ADMIN), SeoSettingsGet, { projectId: site.id }, 'reading the settings')).verification.google, null, 'nothing is saved');
    expect.equal((await getProject(h, expect, site.id, ADMIN)).version, before.version, 'no new version');
  },
  'sites.seo.search-engines.ac3': async ({ h, expect }) => {
    indexNowAnswers(h, 200);
    const site = await siteWith(h, expect, 'Acme home', [...PATHS, '/thank-you'], ADMIN);
    await done(expect, rest(h, ADMIN), PageSeoUpdate, { projectId: site.id, pageId: pageOf(site, '/thank-you').id, seo: { noindex: true } }, 'hiding /thank-you from search');
    const mark = heardMark(h);
    const live = await publishSettled(h, expect, site);
    const host = hostOf(live);
    const posts = indexNowPosts(h, mark, host);
    expect.equal(posts.length, 1, `IndexNow is sent the Site's addresses once (${posts.length} posts)`);
    const post = posts[0];
    if (!post) return;
    expect.equal([...post.urlList].sort(), PATHS.map((p) => addressOf(live, p)).sort(), 'the three indexable addresses on the main address, without the hidden one');
    expect.ok(/^[A-Za-z0-9-]{8,128}$/.test(post.key), `with the Site's key (${post.key})`);
    expect.equal(post.keyLocation, addressOf(live, `/${post.key}.txt`), 'whose file is on the main address');
    const file = await open(h, post.keyLocation);
    expect.equal([file.status, file.body.trim()], [200, post.key], 'the key file answers that key');
  },
  'sites.seo.search-engines.ac4': async ({ h, expect }) => {
    indexNowAnswers(h, 200);
    const site = await siteWith(h, expect, 'Acme home', PATHS, ADMIN);
    const off = await settings(h, expect, site, { indexNow: false }, 'switching the shared notice off');
    expect.equal(off.indexNow, false, 'the switch reads off');
    const mark = heardMark(h);
    const live = await publishSettled(h, expect, site);
    expect.equal(indexNowPosts(h, mark).length, 0, 'nothing is sent');
    expect.equal((await open(h, addressOf(live, '/'))).status, 200, 'the Site is live');
  },
  'sites.seo.search-engines.ac5': async ({ h, expect }) => {
    indexNowAnswers(h, 403);
    const site = await siteWith(h, expect, 'Acme home', PATHS, ADMIN);
    const charged = await usageCount(h, expect);
    const mark = heardMark(h);
    const live = await publishSettled(h, expect, site);
    expect.ok(indexNowPosts(h, mark, hostOf(live)).length >= 1, 'the notice was sent and refused');
    const shown = await open(h, addressOf(live, '/services'));
    expect.equal(shown.status, 200, 'the publish still goes live');
    expect.equal((await getProject(h, expect, site.id, ADMIN)).status, 'published', 'and the Site reads published');
    expect.equal(await usageCount(h, expect), charged, 'nothing is charged to the Wallet');
  },
  'sites.seo.search-engines.ac6': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', PATHS, ADMIN);
    await settings(h, expect, site, { verification: { google: GOOGLE_CODE } }, 'adding the Google code');
    await publishSettled(h, expect, site);
    await settings(h, expect, site, { verification: { google: null } }, 'removing it');
    await undoAction(h, expect, site.id, SeoSettingsUpdate.name, ADMIN);
    const live = await publishSettled(h, expect, site);
    for (const page of await codesOn(h, live, PATHS)) expect.equal(page.google, [GOOGLE_CODE], `${page.path} carries the code again`);
  },
  'sites.seo.search-engines.ac7': async ({ h, expect }) => {
    const site = await siteWith(h, expect, 'Acme home', PATHS, ADMIN);
    await asKim(h, without('edit'), async (kim) => forbiddenEach(expect, await call(kim, SeoSettingsUpdate, { projectId: site.id, verification: { bing: BING_CODE } }), 'adding a verification code'));
    expect.equal((await done(expect, rest(h, ADMIN), SeoSettingsGet, { projectId: site.id }, 'reading the settings')).verification.bing, null, 'no code is added');
  },
  'sites.seo.search-engines.ac8': async ({ h, expect }) => {
    indexNowAnswers(h, 200);
    let mark = heardMark(h);
    const acme = await publishSettled(h, expect, await siteWith(h, expect, 'Acme home', PATHS, ADMIN));
    const acmeKey = indexNowPosts(h, mark, hostOf(acme))[0]?.key ?? '';
    expect.ok(acmeKey !== '', "Acme's Site has a key");
    mark = heardMark(h);
    const made = await project(h, expect, 'website', 'Birch home', { who: BIRCH_ADMIN, subAccount: 'Birch' });
    const birch = await publishSettled(h, expect, made, BIRCH_ADMIN, 'Birch');
    const birchKey = indexNowPosts(h, mark, hostOf(birch))[0]?.key ?? '';
    expect.ok(birchKey !== '', "Birch's Site has a key");
    const read = await open(h, addressOf(acme, `/${acmeKey}.txt`));
    expect.equal([read.status, read.body.trim()], [200, acmeKey], "Acme's host answers Acme's own key");
    expect.ok(acmeKey !== birchKey, "which is not Birch's Site's key");
    expect.equal((await open(h, addressOf(acme, `/${birchKey}.txt`))).status, 404, "and Birch's key file is not on Acme's host");
  },
} satisfies Bindings;
