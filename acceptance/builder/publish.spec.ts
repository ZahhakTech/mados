// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { lacking } from '../_support/platform.ts';
import {
  BIRCH_ADMIN, MISSING, call, done, entries, forbidden, loggedBy, mentions, refused, rest, sameRefusal, undoLast, withRole,
} from '../_support/crm.ts';
import { B, c, edit, getProject, noCookie, offAppHost, openUrl, save, welcome, type Component, type Project } from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'builder.page.publish.ac2': ['builder.projects.update'],
  'builder.page.publish.ac3': ['builder.projects.update'],
  'builder.page.publish.ac6': ['activity-log.undo'],
  'builder.page.publish.ac7': ['activity-log.undo', 'builder.projects.update'],
};

const page = (heading: string, extra: Component[] = []): Component[] => [c('section', {}, [c('heading', { text: heading }), c('text', { text: 'Fresh bread every morning.' }), ...extra])];
const home = (h: Harness, expect: Expect, heading = 'Hello from Acme', extra: Component[] = []) => save(h, expect, 'web', 'Acme home', page(heading, extra));

async function publish(h: Harness, expect: Expect, project: Project, who = 'Sam'): Promise<Project & { live: NonNullable<Project['live']> }> {
  const out = await done(expect, rest(h, who), B.ProjectPublish, { id: project.id }, `${who} publishing '${project.name}'`);
  if (!out.live) throw new Error(`'${project.name}' is not live after publishing`);
  return { ...out, live: out.live };
}

async function shows(h: Harness, url: string): Promise<{ status: number; body: string; response: Response }> {
  const { response, body } = await openUrl(h, url);
  return { status: response.status, body, response };
}

export default {
  'builder.page.publish.ac1': async ({ h, expect }) => {
    const made = await home(h, expect);
    const before = (await entries(h, made.id)).length;
    const live = await publish(h, expect, made);
    expect.equal(live.live.version, made.version, 'the draft version is live');
    offAppHost(h, expect, live.live.url, 'the published page');
    const { status, body, response } = await shows(h, live.live.url);
    expect.equal(status, 200, 'the address opens');
    expect.ok((response.headers.get('content-type') ?? '').startsWith('text/html'), 'as HTML');
    expect.ok(body.includes('Hello from Acme'), "it shows 'Hello from Acme'");
    noCookie(expect, response, 'the published page');
    expect.equal((await entries(h, made.id)).length, before + 1, 'one Activity log entry');
    await loggedBy(h, expect, made.id, 'Sam', 'the publish');
  },
  'builder.page.publish.ac2': async ({ h, expect }) => {
    const made = await home(h, expect);
    await withRole(h, 'Kim', lacking('builder', ['publish']), async () => {
      await edit(h, expect, made, page('Kim was here'), 'Kim');
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, B.ProjectPublish, { id: made.id }), `publishing over ${d.surface}`);
    });
    const now = await getProject(h, expect, made.id);
    expect.equal(now.version, 2, 'the change is saved');
    expect.equal(now.live, null, 'the page is not live');
  },
  'builder.page.publish.ac3': async ({ h, expect }) => {
    const made = await home(h, expect);
    const first = await publish(h, expect, made);
    await edit(h, expect, made, page('Welcome to Acme'));
    const between = await shows(h, first.live.url);
    expect.ok(between.body.includes('Hello from Acme') && !between.body.includes('Welcome to Acme'), "the address shows 'Hello from Acme' until the second publish");
    const second = await publish(h, expect, made);
    expect.equal(second.live.url, first.live.url, 'the address stays the same');
    const after = await shows(h, second.live.url);
    expect.ok(after.body.includes('Welcome to Acme') && !after.body.includes('Hello from Acme'), "and 'Welcome to Acme' after it");
  },
  'builder.page.publish.ac4': async ({ h, expect }) => {
    const made = await welcome(h, expect);
    const message = refused(expect, await call(rest(h, 'Sam'), B.ProjectPublish, { id: made.id }), 'invalid_input', "publishing the email 'Welcome'", 'id');
    mentions(expect, message, ['web'], 'it says only web pages publish');
    expect.equal((await getProject(h, expect, made.id)).live, null, 'nothing is live');
  },
  'builder.page.publish.ac5': async ({ h, expect }) => {
    const made = await home(h, expect);
    const live = await publish(h, expect, made);
    refused(expect, await call(rest(h, 'Sam'), B.ProjectPublish, { id: made.id, version: 9 }), 'invalid_input', 'publishing version 9', 'version');
    expect.equal((await getProject(h, expect, made.id)).live?.version, 1, 'version 1 stays live');
    expect.ok((await shows(h, live.live.url)).body.includes('Hello from Acme'), 'the address still shows version 1');
  },
  'builder.page.publish.ac6': async ({ h, expect }) => {
    const made = await home(h, expect);
    const live = await publish(h, expect, made);
    const off = await done(expect, rest(h, 'Sam'), B.ProjectUnpublish, { id: made.id }, 'unpublishing');
    expect.equal(off.live, null, 'the page is not live');
    const gone = await shows(h, live.live.url);
    expect.ok(gone.status === 404 && !gone.body.includes('Hello from Acme'), `the address answers not found (${gone.status})`);
    await undoLast(h, expect, rest(h, 'Sam'), made.id, 'undoing the unpublish');
    const back = await shows(h, live.live.url);
    expect.ok(back.status === 200 && back.body.includes('Hello from Acme'), 'the address shows the page again');
  },
  'builder.page.publish.ac7': async ({ h, expect }) => {
    const made = await home(h, expect);
    const first = await publish(h, expect, made);
    await edit(h, expect, made, page('Welcome to Acme'));
    await publish(h, expect, made);
    expect.ok((await shows(h, first.live.url)).body.includes('Welcome to Acme'), 'the second publish is live');
    await undoLast(h, expect, rest(h, 'Sam'), made.id, 'undoing the second publish');
    const now = await shows(h, first.live.url);
    expect.ok(now.status === 200 && now.body.includes('Hello from Acme') && !now.body.includes('Welcome to Acme'), "the address shows 'Hello from Acme' again");
    expect.equal((await getProject(h, expect, made.id)).live?.version, 1, 'version 1 is live again');
  },
  'builder.page.publish.ac8': async ({ h, expect }) => {
    const script = '<div id="hours">Open 7 to 7</div><script>document.getElementById("hours").dataset.seen="yes"</script>';
    const made = await home(h, expect, 'Hello from Acme', [c('html', { html: script })]);
    const live = await publish(h, expect, made);
    offAppHost(h, expect, live.live.url, 'the published page');
    const { body, response } = await shows(h, live.live.url);
    expect.ok(body.includes('Open 7 to 7') && body.includes('dataset.seen="yes"') && /<script\b/i.test(body), 'the page carries the script as written');
    noCookie(expect, response, 'the published page');
  },
  'builder.page.publish.ac9': async ({ h, expect }) => {
    const made = await home(h, expect);
    const live = await publish(h, expect, made);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    sameRefusal(expect, await call(birch, B.ProjectUnpublish, { id: made.id }), await call(birch, B.ProjectUnpublish, { id: MISSING }), "the Admin of Birch unpublishing Acme's 'Acme home'");
    expect.ok((await getProject(h, expect, made.id)).live !== null, 'the page stays live');
    expect.ok((await shows(h, live.live.url)).body.includes('Hello from Acme'), 'and its address still shows it');
  },
} satisfies Bindings;
