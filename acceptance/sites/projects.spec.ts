// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as AI from '../contracts/ai.ts';
import {
  ADMIN, BIRCH_ADMIN, DAY, KIM, LEE, MISSING, PL, S, USER, acmeHome, addressOf, approvalOf, approve, asKim, assistant, becomes, call, connectDomain, done, doneWith,
  entryCount, firstPage, forbiddenEach, getProject, listed, loggedBy, loggedByAssistant, mentions, open, opId, ownHost, preview, project, publish, refused, rest,
  sameRefusal, shaped, springSale, texts, undo, without,
} from './helpers.ts';

const BASE = ['sites.projects.create', 'sites.projects.get', 'sites.projects.list'];
const PUBLISHING = [...BASE, 'sites.projects.publish'];

export const uses: BindingFile['uses'] = {
  'sites.project.create.ac1': ['sites.projects.list'],
  'sites.project.create.ac2': ['sites.projects.list'],
  'sites.project.create.ac3': ['sites.projects.list'],
  'sites.project.create.ac4': ['grants.create', 'sites.projects.list'],
  'sites.project.create.ac5': ['sites.projects.get'],
  'sites.project.create.ac6': ['sites.projects.get', 'sites.previews.create'],
  'sites.project.create.ac7': ['activity-log.undo', 'sites.projects.list'],
  'sites.project.list.ac1': ['sites.projects.create', 'sites.forms.create', 'links.create'],
  'sites.project.list.ac4': ['sites.projects.create'],
  'sites.project.list.ac5': PUBLISHING,
  'sites.project.list.ac6': [...PUBLISHING, 'grants.create'],
  'sites.project.delete.ac1': [...PUBLISHING, 'sites.domains.add', 'sites.domains.verify'],
  'sites.project.delete.ac2': PUBLISHING,
  'sites.project.delete.ac3': BASE,
  'sites.project.delete.ac4': [...PUBLISHING, 'sites.domains.add', 'sites.domains.verify', 'sites.versions.list', 'sites.pages.create'],
  'sites.project.delete.ac5': [...BASE, 'grants.create', 'approvals.get', 'approvals.decide'],
  'sites.project.delete.ac6': [...BASE, 'sites.projects.delete', 'assistant.messages.send'],
  'sites.project.delete.ac7': [...BASE, 'sites.projects.delete'],
};

export const pending: BindingFile['pending'] = {
};

function oldSite(h: Parameters<typeof ownHost>[0]): string {
  const host = ownHost(h, 'oldsite.example');
  h.fakes.http.serve(host, () => ({
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    body:
      '<!doctype html><html><head><title>Bakery</title><script>window.stolen = document.cookie</script></head><body>' +
      '<section><h1>Fresh bread daily</h1><p>Open from seven.</p><img src="https://' + host + '/loaf.png" alt="Loaf"></section>' +
      '<form action="https://' + host + '/collect" method="post"><input name="email"><button>Join</button></form></body></html>',
  }));
  return `https://${host}/`;
}

export default {
  'sites.project.create.ac1': async ({ h, expect }) => {
    for (const d of h.as(USER, { subAccount: 'Acme' }).drivers) {
      const name = `Spring sale ${opId().slice(0, 8)}`;
      const made = shaped(expect, S.ProjectCreate, await call(d, S.ProjectCreate, { type: 'funnel', name, start: { kind: 'blank' } }), `creating the funnel over ${d.surface}`);
      expect.equal([made.type, made.status, made.live, made.pages.length], ['funnel', 'draft', null, 1], 'an unpublished draft funnel with one page');
      expect.ok(typeof made.styles.tokens === 'object' && typeof made.styles.css === 'string', 'it has a style file');
      const rows = await listed(h, expect, { query: name });
      expect.equal(rows.filter((r) => r.name === name).map((r) => [r.id, r.status]), [[made.id, 'draft']], 'the sites list shows it as a draft');
      expect.equal(await entryCount(h, made.id), 1, 'one Activity log entry');
      await loggedBy(h, expect, made.id, USER, 'the creation');
    }
  },
  'sites.project.create.ac2': async ({ h, expect }) => {
    const name = `Website ${opId().slice(0, 8)}`;
    await asKim(h, without('create'), async () => {
      for (const d of h.as(KIM, { subAccount: 'Acme' }).drivers) forbiddenEach(expect, await call(d, S.ProjectCreate, { type: 'website', name }), `creating a website over ${d.surface}`);
    });
    expect.equal((await listed(h, expect, { query: name })).length, 0, 'nothing is written');
  },
  'sites.project.create.ac3': async ({ h, expect }) => {
    const d = rest(h, USER);
    refused(expect, await call(d, S.ProjectCreate, { type: 'website', name: '' }), 'invalid_input', 'creating a project with an empty name', 'name');
    const name = `Gallery ${opId().slice(0, 8)}`;
    const message = refused(expect, await call(d, S.ProjectCreate, { type: 'gallery' as 'website', name }), 'invalid_input', 'creating a project of a type that does not exist', 'type');
    mentions(expect, message, ['funnel', 'website'], 'the reason lists the types there are');
    expect.equal((await listed(h, expect, { query: name })).length, 0, 'nothing is written');
  },
  'sites.project.create.ac4': async ({ h, expect }) => {
    const { grant, driver } = await assistant(h, expect);
    const name = `Acme home ${opId().slice(0, 8)}`;
    const operationId = opId();
    const first = await call(driver, S.ProjectCreate, { type: 'website', name }, { operationId, loseFirstReply: true });
    const again = shaped(expect, S.ProjectCreate, await call(driver, S.ProjectCreate, { type: 'website', name }, { operationId }), 'the retry with the same operation_id');
    if (first.ok) expect.equal((first.data as { id: string }).id, again.id, 'the retry returns the saved result');
    expect.equal((await listed(h, expect, { query: name })).filter((r) => r.name === name).map((r) => r.id), [again.id], 'one draft website exists');
    expect.equal(again.status, 'draft', 'a draft');
    await loggedByAssistant(h, expect, again.id, grant.id, USER, 'the creation');
  },
  'sites.project.create.ac5': async ({ h, expect }) => {
    const made = await springSale(h, expect);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    sameRefusal(expect, await call(birch, S.ProjectGet, { id: made.id }), await call(birch, S.ProjectGet, { id: MISSING }), "the Admin of Birch fetching Acme's 'Spring sale'");
  },
  'sites.project.create.ac6': async ({ h, expect }) => {
    const url = oldSite(h);
    const made = await project(h, expect, 'website', 'Bakery import', { start: { kind: 'import', url } });
    expect.equal(made.status, 'draft', 'the import is a draft');
    const words = made.pages.flatMap((p) => texts(p.document.body));
    expect.ok(words.includes('Fresh bread daily') && words.includes('Open from seven.'), `the text became editable components, got ${JSON.stringify(words)}`);
    const types = JSON.stringify(made.pages.map((p) => p.document.body));
    expect.ok(types.includes('"image"') && types.includes('loaf.png'), 'the image became an image component');
    expect.ok(!/"(script|form|html)"/.test(types) && !types.includes('stolen') && !types.includes('/collect'), 'no script, form or raw markup from the source is kept');
    mentions(expect, made.notes.join(' '), ['script', 'form'], 'a note lists the dropped script and form');
    const shown = await open(h, (await preview(h, expect, made)).url);
    expect.ok(!shown.body.includes('stolen') && !shown.body.includes('/collect'), 'nothing from the source runs on the page');
  },
  'sites.project.create.ac7': async ({ h, expect }) => {
    const made = await springSale(h, expect);
    await undo(h, expect, made.id);
    const trash = await listed(h, expect, { trash: true });
    expect.ok(trash.some((r) => r.id === made.id && r.deletedAt !== null), "'Spring sale' is in the trash");
    expect.ok(!(await listed(h, expect)).some((r) => r.id === made.id), 'and out of the list');
  },

  'sites.project.list.ac1': async ({ h, expect }) => {
    const funnel = await springSale(h, expect);
    const site = await acmeHome(h, expect);
    const form = await done(expect, rest(h, USER), S.FormCreate, { name: `Quote request ${opId().slice(0, 6)}`, fields: [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email' }] }, 'building a form');
    const qr = await done(expect, rest(h, USER), PL.LinkCreate, { kind: 'qr', name: `Menu code ${opId().slice(0, 6)}`, destination: { url: 'https://acme.example/menu' } }, 'making a QR code');
    const rows = await listed(h, expect, { type: 'funnel' });
    expect.ok(rows.every((r) => r.type === 'funnel'), 'only funnels show');
    const row = rows.find((r) => r.id === funnel.id);
    expect.ok(row !== undefined && row.status === 'draft' && row.domain === null && typeof row.updatedAt === 'string', 'the funnel shows with its status, domain and last change');
    const others = [site.id, form.projectId, qr.link?.id ?? ''];
    expect.ok(!rows.some((r) => others.includes(r.id)), 'the website, the form and the QR code do not');
  },
  'sites.project.list.ac2': async ({ h, expect }) => {
    await springSale(h, expect);
    await asKim(h, without('view'), async () => {
      for (const d of h.as(KIM, { subAccount: 'Acme' }).drivers) {
        const outcome = await call(d, S.ProjectList, {});
        forbiddenEach(expect, outcome, `opening the sites list over ${d.surface}`);
        expect.ok(!JSON.stringify(outcome).includes('Spring sale'), 'no project names are shown');
      }
    });
  },
  'sites.project.list.ac3': async ({ h, expect }) => {
    const message = refused(expect, await call(rest(h, USER), S.ProjectList, { type: 'gallery' as 'funnel' }), 'invalid_input', "listing with the type 'gallery'", 'type');
    mentions(expect, message, ['funnel', 'website', 'store', 'form', 'qr-code'], 'the error lists the allowed types');
  },
  'sites.project.list.ac5': async ({ h, expect }) => {
    const sale = await springSale(h, expect);
    const browser = await h.browser();
    const page = await browser.page({ as: USER, subAccount: 'Acme' });
    await page.goto(browser.path('Acme', 'sites'));
    const row = page.locator(`[data-testid="project-row"][data-project-id="${sale.id}"]`);
    const status = row.locator('[data-testid="project-status"]');
    const shown = await status.waitFor({ state: 'visible', timeout: 15_000 }).then(() => true, () => false);
    expect.ok(shown, "Sam's open sites list shows 'Spring sale'");
    expect.equal((await status.innerText()).trim(), 'Draft', 'as a draft');
    await publish(h, expect, sale, KIM);
    const live = await row.locator('[data-testid="project-status"]', { hasText: 'Published' }).waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false);
    expect.ok(live, "Sam's list shows 'Spring sale' as published without a reload");
  },
  'sites.project.list.ac4': async ({ h, expect }) => {
    const acme = await springSale(h, expect);
    const birch = await springSale(h, expect, { who: BIRCH_ADMIN, subAccount: 'Birch' });
    const rows = await listed(h, expect, { type: 'funnel' }, LEE, 'Birch');
    expect.ok(rows.some((r) => r.id === birch.id) && !rows.some((r) => r.id === acme.id), "Birch's list shows only Birch's funnel");
    const outcome = await call(rest(h, LEE, 'Acme'), S.ProjectList, { type: 'funnel' });
    expect.ok(!outcome.ok, `Acme's list is refused, got ${JSON.stringify(outcome).slice(0, 200)}`);
  },
  'sites.project.list.ac6': async ({ h, expect }) => {
    const a = await publish(h, expect, await springSale(h, expect));
    const b = await publish(h, expect, await springSale(h, expect));
    const draft = await springSale(h, expect);
    const { driver } = await assistant(h, expect);
    const theirs = (await done(expect, driver, S.ProjectList, { type: 'funnel', status: 'published', limit: 200 }, 'the assistant asking for published funnels')).projects;
    const screen = await listed(h, expect, { type: 'funnel', status: 'published' });
    for (const id of [a.id, b.id]) {
      const mine = screen.find((r) => r.id === id);
      const its = theirs.find((r) => r.id === id);
      expect.ok(its !== undefined && mine !== undefined, 'both published funnels are answered');
      expect.equal([its?.status, its?.domain, its?.url], [mine?.status, mine?.domain, mine?.url], 'with the statuses and domains the list shows');
    }
    expect.ok(!theirs.some((r) => r.id === draft.id), 'the draft is not');
  },

  'sites.project.delete.ac1': async ({ h, expect }) => {
    const made = await publish(h, expect, await springSale(h, expect));
    const host = ownHost(h, 'www.acmehome.example');
    await connectDomain(h, expect, made, host);
    const custom = `https://${host}/`;
    expect.equal((await open(h, custom)).status, 200, 'it serves on its domain first');
    await done(expect, rest(h, USER), S.ProjectDelete, { id: made.id }, 'deleting it');
    await becomes(h, custom, (s) => s.status === 404, 'the domain to stop serving');
    await becomes(h, addressOf(made), (s) => s.status === 404, 'the default address to stop serving');
    expect.ok(!(await listed(h, expect)).some((r) => r.id === made.id), 'it leaves the list');
    const inTrash = (await listed(h, expect, { trash: true })).find((r) => r.id === made.id);
    expect.ok(inTrash?.deletedAt !== null && inTrash?.deletedAt !== undefined, 'it shows in the trash with its deletion date');
    await loggedBy(h, expect, made.id, USER, 'the deletion');
  },
  'sites.project.delete.ac2': async ({ h, expect }) => {
    const made = await publish(h, expect, await springSale(h, expect));
    await asKim(h, without('delete'), async () => {
      for (const d of h.as(KIM, { subAccount: 'Acme' }).drivers) forbiddenEach(expect, await call(d, S.ProjectDelete, { id: made.id }), `deleting over ${d.surface}`);
    });
    expect.equal((await getProject(h, expect, made.id)).status, 'published', "'Spring sale' stays published");
    expect.equal((await open(h, addressOf(made))).status, 200, 'and serving');
  },
  'sites.project.delete.ac3': async ({ h, expect }) => {
    const made = await springSale(h, expect);
    await done(expect, rest(h, USER), S.ProjectDelete, { id: made.id }, 'deleting it');
    await h.clock.advance(31 * DAY);
    refused(expect, await call(rest(h, USER), S.ProjectRestore, { id: made.id }), 'not_found', 'restoring it 31 days later');
  },
  'sites.project.delete.ac4': async ({ h, expect }) => {
    let made = await springSale(h, expect);
    made = (await done(expect, rest(h, USER), S.PageCreate, { projectId: made.id, name: 'thank you', path: '/thank-you', after: firstPage(made).id }, 'adding a step')).project;
    const live = await publish(h, expect, made);
    const host = ownHost(h, 'www.acmehome.example');
    await connectDomain(h, expect, made, host);
    const versions = (await done(expect, rest(h, USER), S.VersionsList, { projectId: made.id, limit: 200 }, 'listing versions')).versions.length;
    await done(expect, rest(h, USER), S.ProjectDelete, { id: made.id }, 'deleting it');
    await h.clock.advance(DAY);
    const back = await done(expect, rest(h, USER), S.ProjectRestore, { id: made.id }, 'restoring it');
    expect.equal([back.status, back.live, back.domain], ['draft', null, host], 'it comes back as an unpublished draft with its domain');
    expect.equal(back.pages.map((p) => p.path), made.pages.map((p) => p.path), 'with its pages');
    expect.equal((await done(expect, rest(h, USER), S.VersionsList, { projectId: made.id, limit: 200 }, 'listing versions again')).versions.length >= versions, true, 'and its versions');
    const again = await publish(h, expect, back);
    expect.equal(again.live.url, live.live.url, 'publishing serves the same default address');
    expect.equal((await open(h, `https://${host}/thank-you`)).status, 200, 'and the same domain addresses');
  },
  'sites.project.delete.ac5': async ({ h, expect }) => {
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) ids.push((await project(h, expect, 'funnel', `Draft funnel ${i}`)).id);
    const { driver } = await assistant(h, expect);
    const approvalId = approvalOf(expect, await call(driver, S.ProjectDelete, { ids }), 'the assistant deleting 25 funnels');
    expect.equal((await done(expect, driver, PL.ApprovalGet, { id: approvalId }, 'polling the approval')).status, 'waiting', 'the request waits for a person');
    const live = await listed(h, expect, { type: 'funnel' });
    expect.ok(ids.every((id) => live.some((r) => r.id === id)), 'nothing is deleted while it waits');
    await approve(h, expect, approvalId, ADMIN);
    await doneWith(expect, driver, S.ProjectDelete, { ids }, 'the approved deletion', { approvalId });
    const trash = await listed(h, expect, { trash: true });
    expect.ok(ids.every((id) => trash.some((r) => r.id === id)), 'all 25 move to the trash');
  },
  'sites.project.delete.ac6': async ({ h, expect }) => {
    const old = await project(h, expect, 'funnel', 'Old offer', { who: ADMIN });
    await done(expect, rest(h, ADMIN), S.ProjectDelete, { id: old.id }, "deleting 'Old offer'");
    h.fakes.ai.script([{ tool: 'sites.trash.empty', input: {} }, { text: 'Please confirm.' }]);
    const asked = await done(expect, rest(h, ADMIN), AI.MessagesSend, { text: 'Empty the sites trash' }, 'asking the assistant to empty the trash');
    const card = asked.message.previews.find((c) => c.tool === 'sites.trash.empty');
    expect.ok(card !== undefined && card.summary.includes(old.name), `the preview card names '${old.name}'`);
    mentions(expect, card?.summary ?? '', ['cannot'], 'and says it cannot be restored afterwards');
    expect.ok((await listed(h, expect, { trash: true })).some((r) => r.id === old.id), 'nothing is purged until the Admin confirms');
  },
  'sites.project.delete.ac7': async ({ h, expect }) => {
    const made = await springSale(h, expect);
    await done(expect, rest(h, USER), S.ProjectDelete, { id: made.id }, 'deleting it');
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    sameRefusal(expect, await call(birch, S.ProjectRestore, { id: made.id }), await call(birch, S.ProjectRestore, { id: MISSING }), "the Admin of Birch restoring Acme's 'Spring sale'");
    expect.ok((await listed(h, expect, { trash: true })).some((r) => r.id === made.id), "it stays in Acme's trash");
  },
} satisfies Bindings;
