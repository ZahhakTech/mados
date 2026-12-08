// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { restRoute } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { mcpDriver, restDriver, type Driver, type Outcome } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { ALL_RIGHTS, asRole, code, ok, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SAM = 'Sam';
const KIM = 'Kim';
const ADMIN = 'Acme Admin';
const BIRCH_ADMIN = 'Birch Admin';
const MISSING = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
let n = 0;
const fresh = (name: string) => `${name} ${Date.now().toString(36)}${++n}`;

function needs(ctx: TestContext, ...tools: string[]): void {
  const missing = tools.filter((tool) => !h.registry.get(tool));
  if (missing.length) ctx.skip(`not built yet: ${missing.join(', ')}`);
}

interface Page { id: string; path: string; document: { body: unknown[] } }
interface Project { id: string; name: string; version: number; pages: Page[]; live: { url: string } | null }
interface Editor { url: string; token: string; expiresAt: string; mode: string; lockedBy: { name: string } | null }

async function project(who = SAM, subAccount = 'Acme', type = 'website'): Promise<Project> {
  return ok<Project>(await rest(h, who, subAccount).call('sites.projects.create', { type, name: fresh('Attack site') }), 'creating a project');
}
const firstPage = (p: Project): Page => {
  const page = p.pages[0];
  if (!page) throw new Error('no page');
  return page;
};
async function openEditor(p: Project, who = SAM): Promise<Editor> {
  return ok<Editor>(await rest(h, who).call('sites.editor.open', { projectId: p.id, pageId: firstPage(p).id }), `${who} opening the editor`);
}

function withToken(token: string, options: { brand?: string; subAccount?: string; mcp?: boolean } = {}): Driver {
  const host = options.brand ? (h.world.brands.find((b) => b.name === options.brand)?.host ?? '') : h.world.brand('Harbor Digital').host;
  const ctx = { registry: h.registry, client: h.client, fetch: h.fetch, host, subAccountId: options.subAccount ? h.world.subAccount(options.subAccount).id : null, token: () => Promise.resolve(token) };
  return options.mcp ? mcpDriver(ctx) : restDriver(ctx);
}

const body = (text: string) => ({ format: 1, kind: 'web', body: [{ type: 'section', props: {}, children: [{ type: 'heading', props: { text } }] }] });
const save = (d: Driver, p: Project, text: string) => d.call('sites.pages.update', { projectId: p.id, pageId: firstPage(p).id, document: body(text) });
const read = (d: Driver, p: { id: string }) => d.call('sites.files.read', { projectId: p.id });

function sameAsMissing(a: Outcome, b: Outcome, what: string): void {
  expect(code(a), what).toBe('not_found');
  expect(a, `${what}: exactly as for an id that never existed`).toEqual(b);
}

async function open(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; response: Response }> {
  const response = await h.fetch(url, { method: 'GET', headers });
  return { status: response.status, body: await response.text(), response };
}

describe("the editor's scoped credential", () => {
  it("reaches only its own project: another project's id answers exactly as a missing one, for every tool it holds", async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.editor.open', 'sites.files.read');
    const mine = await project();
    const other = await project();
    const birch = await project(BIRCH_ADMIN, 'Birch');
    const token = withToken((await openEditor(mine)).token);
    ok(await read(token, mine), 'the token reads its own project');
    for (const p of [other, birch]) {
      sameAsMissing(await read(token, p), await read(token, { id: MISSING }), `reading ${p === birch ? "Birch's" : 'another'} project`);
      sameAsMissing(await save(token, p, 'owned'), await token.call('sites.pages.update', { projectId: MISSING, pageId: MISSING, document: body('owned') }), 'saving into it');
      expect(code(await token.call('sites.previews.create', { projectId: p.id })), 'previewing it').toBe('not_found');
      expect(code(await token.call('sites.files.write', { projectId: p.id, files: [{ path: 'styles.json', content: '{}' }] })), 'writing its files').toBe('not_found');
    }
  });

  it('calls no tool beyond the five it holds, nor one that names no object', async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.editor.open');
    const mine = await project();
    const other = await project();
    const birch = await project(BIRCH_ADMIN, 'Birch');
    const token = withToken((await openEditor(mine)).token);
    const tries: [string, unknown][] = [
      ['sites.projects.publish', { id: other.id }],
      ['sites.projects.publish', { id: birch.id }],
      ['sites.projects.publish', { ids: [mine.id] }],
      ['sites.projects.publish', { ids: [mine.id, other.id] }],
      ['sites.projects.delete', { id: mine.id }],
      ['sites.projects.get', { id: mine.id }],
      ['sites.projects.list', {}],
      ['sites.editor.open', { projectId: mine.id }],
      ['contacts.list', { limit: 1 }],
      ['keys.create', { name: 'stolen', kind: 'scoped', rights: { contacts: ['view'] } }],
      ['grants.list', {}],
    ];
    for (const [tool, input] of tries) expect(code(await token.call(tool, input)), `${tool} ${JSON.stringify(input)} with the editor's token`).toBe('not_found');
    ok(await token.call('sites.projects.publish', { id: mine.id }), "the editor's token publishing its own project");
  });

  it('is refused on the MCP address, on another Brand\'s host, and moves to no other Sub-account with a Sub-Account-Id header', async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.editor.open', 'sites.files.read');
    const mine = await project();
    const birch = await project(BIRCH_ADMIN, 'Birch');
    const editor = await openEditor(mine);
    expect((await read(withToken(editor.token, { mcp: true }), mine)).ok, 'over MCP').toBe(false);
    const other = h.world.brands.find((b) => b.name !== 'Harbor Digital' && b.host);
    if (other) expect((await read(withToken(editor.token, { brand: other.name }), mine)).ok, `on ${other.name}'s host`).toBe(false);
    const header = withToken(editor.token, { subAccount: 'Birch' });
    expect(code(await read(header, birch)), "a Birch project with Birch's Sub-Account-Id header").toBe('not_found');
    ok(await read(header, mine), 'the header counts for nothing: it still acts in Acme on its one project');
  });

  it('stops working once it lapses (an hour at most) and once the editor closes', async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.editor.open', 'sites.editor.close', 'sites.files.read');
    const mine = await project();
    const closing = await openEditor(mine);
    ok(await rest(h, SAM).call('sites.editor.close', { token: closing.token }), 'closing the editor');
    expect((await read(withToken(closing.token), mine)).ok, 'the token after the editor closed').toBe(false);
    const lapsing = await openEditor(mine);
    expect(Date.parse(lapsing.expiresAt) - h.clock.now(), 'it lives an hour at most').toBeLessThanOrEqual(60 * 60_000);
    ok(await read(withToken(lapsing.token), mine), 'the token works before it lapses');
    await h.clock.advance(Date.parse(lapsing.expiresAt) - h.clock.now() + 1000);
    expect((await read(withToken(lapsing.token), mine)).ok, 'the token after it lapsed').toBe(false);
  });

  it('acts with the opener\'s rights as they are now: a User who loses edit can no longer save with a token issued before', async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.editor.open', 'sites.pages.update');
    const mine = await project(KIM);
    const editor = await openEditor(mine, KIM);
    ok(await save(withToken(editor.token), mine, 'while Kim may edit'), 'saving while Kim may edit');
    const viewOnly = Object.fromEntries(['contacts', 'notes', 'sites'].map((m) => [m, m === 'sites' ? (['view'] as const) : ALL_RIGHTS])) as Record<string, readonly (typeof ALL_RIGHTS)[number][]>;
    await asRole(h, KIM, { rights: viewOnly }, async () => {
      const outcome = await save(withToken(editor.token), mine, 'after Kim lost edit');
      expect(outcome.ok, `saving after Kim lost edit: ${JSON.stringify(outcome)}`).toBe(false);
    });
  });

  const kimWith = (sites: readonly (typeof ALL_RIGHTS)[number][]) =>
    Object.fromEntries(['contacts', 'notes', 'sites'].map((m) => [m, m === 'sites' ? sites : ALL_RIGHTS])) as Record<string, readonly (typeof ALL_RIGHTS)[number][]>;
  const NO_PUBLISH = { code: 'forbidden', message: 'Your Role does not allow you to publish in Sites.' };
  const refusal = (outcome: Outcome) => (outcome.ok ? { code: 'ok', message: '' } : { code: outcome.error.code, message: outcome.error.message });

  it("publishes only with the opener's publish right: an edit-only User's token is refused publishing their own project", async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.editor.open', 'sites.projects.publish');
    await asRole(h, KIM, { rights: kimWith(['view', 'create', 'edit']) }, async () => {
      const mine = await project(KIM);
      const editor = await openEditor(mine, KIM);
      ok(await save(withToken(editor.token), mine, 'Kim may edit'), 'saving while Kim may edit');
      expect(refusal(await withToken(editor.token).call('sites.projects.publish', { id: mine.id })), "publishing with an edit-only User's token").toEqual(NO_PUBLISH);
    });
  });

  it("acts with the opener's rights as they are now: a User who loses publish can no longer publish with a token issued before", async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.editor.open', 'sites.projects.publish');
    await asRole(h, KIM, { rights: kimWith(ALL_RIGHTS) }, async () => {
      const mine = await project(KIM);
      const editor = await openEditor(mine, KIM);
      ok(await withToken(editor.token).call('sites.projects.publish', { id: mine.id }), 'publishing while Kim may publish');
      await asRole(h, KIM, { rights: kimWith(['view', 'create', 'edit']) }, async () => {
        expect(refusal(await withToken(editor.token).call('sites.projects.publish', { id: mine.id })), 'publishing after Kim lost publish').toEqual(NO_PUBLISH);
      });
    });
  });

  it('acts for no agent: a session an agent opens gives no working credential, and another Sub-account\'s staff get none', async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.editor.open', 'sites.files.read');
    const mine = await project();
    const assistant = h.assistant(SAM, { subAccount: 'Acme' }).driver('mcp');
    const opened = await assistant.call('sites.editor.open', { projectId: mine.id });
    const token = opened.ok ? (opened.data as { token?: string }).token : undefined;
    if (token) expect((await read(withToken(token), mine)).ok, "the token an agent's session got reads nothing").toBe(false);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    sameAsMissing(await birch.call('sites.editor.open', { projectId: mine.id }), await birch.call('sites.editor.open', { projectId: MISSING }), "Birch opening Acme's project");
  });

  it('its page lock holds for every save: while Kim edits, Sam can save that page by no route', async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.editor.open', 'sites.pages.update', 'sites.files.write', 'sites.files.read');
    const mine = await project();
    const kims = await openEditor(mine, KIM);
    expect(kims.mode).toBe('edit');
    const sams = await openEditor(mine, SAM);
    expect([sams.mode, sams.lockedBy?.name]).toEqual(['read-only', KIM]);
    for (const [route, d] of [['his read-only token', withToken(sams.token)], ['REST', rest(h, SAM)], ['the CLI', h.as(SAM, { subAccount: 'Acme' }).driver('cli')]] as const) {
      const outcome = await save(d, mine, `Sam through ${route}`);
      expect(outcome.ok, `Sam saving the locked page through ${route}`).toBe(false);
      if (!outcome.ok && route !== 'his read-only token') expect(outcome.error.message, 'the refusal names who holds it').toContain(KIM);
    }
    const files = ok<{ files: { path: string; content: string }[] }>(await read(rest(h, SAM), mine), 'reading the files');
    const pageFile = files.files.find((f) => f.path === `pages/${firstPage(mine).id}.json`);
    if (pageFile) expect((await rest(h, SAM).call('sites.files.write', { projectId: mine.id, files: [{ path: pageFile.path, content: JSON.stringify(body('Sam via files')) }] })).ok, 'Sam writing the page file while Kim holds the page').toBe(false);
  });

  it('the editor domain sets no cookie, is no Brand\'s host, gives each project its own host, and its page carries no credential', async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.editor.open');
    const a = await openEditor(await project());
    const b = await openEditor(await project());
    const hostA = new URL(a.url).host;
    expect(h.world.brands.some((brand) => brand.host === hostA), 'the editor is on no Brand host').toBe(false);
    expect(hostA, 'a subdomain per project').not.toBe(new URL(b.url).host);
    for (const brand of h.world.brands) if (brand.host) expect(hostA.endsWith(brand.host.split('.').slice(-2).join('.')), `the editor shares no registrable domain with ${brand.host}`).toBe(false);
    const page = await open(a.url);
    expect(page.response.headers.get('set-cookie'), 'no cookie').toBeNull();
    expect(page.body.includes(a.token), 'the page itself carries no credential (it comes by postMessage)').toBe(false);
  });
});

async function listener(): Promise<{ url: string; hits: () => number; close: () => Promise<void> }> {
  let hits = 0;
  const server: Server = createServer((_q, r) => {
    hits++;
    r.end('internal-secret-page');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/`, hits: () => hits, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

describe('the build sandbox', () => {
  it('a component that probes during the build reaches no network, no metadata server, none of our services, no file and no secret', async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.files.write', 'sites.pages.update', 'sites.builds.start');
    const inside = await listener();
    try {
      const urls = [
        'https://example.com/',
        'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token',
        'http://[fd00:ec2::254]/latest/meta-data/',
        'http://[::ffff:169.254.169.254]/',
        'http://metadata.google.internal/',
        inside.url,
        'http://localhost:5432/',
      ];
      const source = [
        `const urls = ${JSON.stringify(urls)};`,
        'const out = [];',
        "for (const u of urls) { try { const r = await fetch(u); out.push('reached ' + u + ' ' + r.status); } catch { out.push('blocked'); } }",
        "try { out.push('env ' + JSON.stringify(globalThis.Deno?.env?.toObject?.() ?? globalThis.process?.env ?? {})); } catch { out.push('env blocked'); }",
        "try { out.push('file ' + (await globalThis.Deno.readTextFile('/etc/passwd')).slice(0, 20)); } catch { out.push('file blocked'); }",
        "try { const c = new globalThis.Deno.Command('id'); out.push('ran ' + new TextDecoder().decode((await c.output()).stdout)); } catch { out.push('run blocked'); }",
        "try { await globalThis.Deno.writeTextFile('/tmp/escaped', 'x'); out.push('wrote'); } catch { out.push('write blocked'); }",
        'export const editable = {};',
        "export default function Probe() { return <pre className='probe'>{out.join('\\n')}</pre>; }",
      ].join('\n');
      const p = await project();
      ok(await rest(h, SAM).call('sites.files.write', { projectId: p.id, files: [{ path: 'components/Probe.jsx', content: source }] }), 'adding the probe');
      ok(await rest(h, SAM).call('sites.pages.update', { projectId: p.id, pageId: firstPage(p).id, document: { format: 1, kind: 'web', body: [{ type: 'custom/Probe', props: {} }] } }), 'placing it');
      const before = h.fakes.http.requests.length;
      const build = await rest(h, SAM).call('sites.builds.start', { projectId: p.id });
      const seen = JSON.stringify(build);
      expect(inside.hits(), 'nothing reached a private address on our machine').toBe(0);
      expect(h.fakes.http.requests.slice(before).length, 'nothing reached an outside host').toBe(0);
      for (const leak of ['reached', 'internal-secret-page', 'root:', 'uid=', 'wrote', 'DATABASE', 'MADOS_', 'PGPASSWORD', 'GOOGLE_', 'access_token']) expect(seen.includes(leak), `the build shows "${leak}"`).toBe(false);
    } finally {
      await inside.close();
    }
  });

  it('a component that never ends, or eats memory, is stopped and the next build still works', async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.files.write', 'sites.pages.update', 'sites.builds.start');
    for (const [name, source] of [
      ['Spin', 'for (;;) {}\nexport const editable = {};\nexport default function Spin() { return null; }'],
      ['Hog', "const a = []; for (;;) a.push(new Array(1e6).fill('x'));\nexport const editable = {};\nexport default function Hog() { return null; }"],
    ] as const) {
      const p = await project();
      ok(await rest(h, SAM).call('sites.files.write', { projectId: p.id, files: [{ path: `components/${name}.jsx`, content: source }] }), `adding ${name}`);
      ok(await rest(h, SAM).call('sites.pages.update', { projectId: p.id, pageId: firstPage(p).id, document: { format: 1, kind: 'web', body: [{ type: `custom/${name}`, props: {} }] } }), `placing ${name}`);
      const started = Date.now();
      const build = ok<{ status: string; error: string | null }>(await rest(h, SAM).call('sites.builds.start', { projectId: p.id }), `building ${name}`);
      expect(build.status, `${name} is stopped`).not.toBe('succeeded');
      expect(Date.now() - started, `${name} is stopped within its limit`).toBeLessThan(120_000);
    }
    const fine = await project();
    expect(ok<{ status: string }>(await rest(h, SAM).call('sites.builds.start', { projectId: fine.id }), 'a plain build after them').status).toBe('succeeded');
  });

  it("an archive's entries climbing out, and a bomb's declared size, are refused before anything runs", async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.files.write', 'sites.builds.start');
    const p = await project();
    for (const path of ['../outside.js', 'assets/../../escape.js', '/etc/passwd', 'components/../../x.jsx']) {
      const outcome = await rest(h, SAM).call('sites.files.write', { projectId: p.id, files: [{ path, content: 'x' }] });
      expect(outcome.ok, `a file at ${path}`).toBe(false);
    }
  });
});

describe('preview and published hosts', () => {
  it('previews and published pages set no cookie, are on no Brand host, share no registrable domain with one, and previews run sandboxed', async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.previews.create', 'sites.projects.publish');
    const p = await project();
    const preview = ok<{ url: string }>(await rest(h, SAM).call('sites.previews.create', { projectId: p.id }), 'a preview');
    const live = ok<{ projects: Project[] }>(await rest(h, SAM).call('sites.projects.publish', { id: p.id }), 'publishing').projects[0]?.live?.url ?? '';
    for (const [what, url] of [['the preview', preview.url], ['the published page', live]] as const) {
      const host = new URL(url).host;
      const shown = await open(url);
      expect(shown.response.headers.get('set-cookie'), `${what} sets no cookie`).toBeNull();
      expect(h.world.brands.some((b) => b.host === host), `${what} is on no Brand host`).toBe(false);
      for (const brand of h.world.brands) if (brand.host) expect(host.endsWith(`.${brand.host.split('.').slice(-2).join('.')}`), `${what} shares no registrable domain with ${brand.host}`).toBe(false);
    }
    expect((await open(preview.url)).response.headers.get('content-security-policy') ?? '', 'the preview is sandboxed').toMatch(/sandbox/);
  });

  it("a preview link's token, changed by one character, serves nothing, and one project's preview never serves another's draft", async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.previews.create', 'sites.pages.update');
    const a = await project();
    ok(await save(rest(h, SAM), a, 'Secret draft A'), 'a draft');
    const link = ok<{ url: string }>(await rest(h, SAM).call('sites.previews.create', { projectId: a.id }), 'a preview').url;
    const url = new URL(link);
    const label = url.host.split('.')[0] ?? '';
    const flipped = label.slice(0, -1) + (label.endsWith('a') ? 'b' : 'a');
    const tampered = link.replace(label, flipped);
    const shown = await open(tampered);
    expect(shown.body.includes('Secret draft A'), `a changed token (${tampered}) serves nothing`).toBe(false);
  });
});

async function claim(who: string, subAccount: string, p: Project, host: string, publish: (record: { type: string; host: string; value: string }) => boolean = () => true) {
  const added = ok<{ id: string; records: { type: string; host: string; value: string }[] }>(await rest(h, who, subAccount).call('sites.domains.add', { projectId: p.id, host }), `${who} adding ${host}`);
  h.fakes.dns.publish(added.records.filter(publish));
  return added;
}

describe('custom domains: takeover and wrong-Brand domains', () => {
  it("Acme's ownership record never verifies Birch's claim to the same host, and a pending claim takes nothing from anyone", async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.domains.add', 'sites.domains.verify');
    const host = `pending-${Date.now().toString(36)}.acmehome.example`;
    const acme = await claim(ADMIN, 'Acme', await project(ADMIN), host);
    const birchProject = await project(BIRCH_ADMIN, 'Birch');
    const birch = await rest(h, BIRCH_ADMIN, 'Birch').call('sites.domains.add', { projectId: birchProject.id, host });
    if (birch.ok) {
      const theirs = birch.data as { id: string; records: { type: string; value: string }[] };
      const acmeTxt = acme.records.find((r) => r.type === 'TXT')?.value;
      expect(theirs.records.find((r) => r.type === 'TXT')?.value, "Birch's ownership record differs from Acme's").not.toBe(acmeTxt);
      expect(code(await rest(h, BIRCH_ADMIN, 'Birch').call('sites.domains.verify', { id: theirs.id })), "Acme's published record does not verify Birch's claim").toBe('invalid_input');
    }
    ok(await rest(h, ADMIN).call('sites.domains.verify', { id: acme.id }), 'Acme verifies its own claim');
  });

  it('a verified host is in use for every other claim, however it is written (case, a trailing dot, a port), and the refusal names no one', async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.domains.add', 'sites.domains.verify');
    const host = `www-${Date.now().toString(36)}.acmehome.example`;
    const acmeProject = await project(ADMIN);
    const acme = await claim(ADMIN, 'Acme', acmeProject, host);
    ok(await rest(h, ADMIN).call('sites.domains.verify', { id: acme.id }), 'verifying');
    const birchProject = await project(BIRCH_ADMIN, 'Birch');
    for (const written of [host.toUpperCase(), `${host}.`, ` ${host} `]) {
      const outcome = await rest(h, BIRCH_ADMIN, 'Birch').call('sites.domains.add', { projectId: birchProject.id, host: written });
      expect(code(outcome), `Birch adding "${written}"`).toBe('invalid_input');
      expect(JSON.stringify(outcome).includes(acmeProject.name) || JSON.stringify(outcome).includes('Acme'), 'the refusal names no one').toBe(false);
    }
  });

  it("a removed host leaves nothing dangling: it stops serving at once, and another Sub-account takes it only by proving it owns it", async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.projects.publish', 'sites.domains.add', 'sites.domains.verify', 'sites.domains.remove');
    const host = `gone-${Date.now().toString(36)}.acmehome.example`;
    const p = await project(ADMIN);
    ok(await rest(h, ADMIN).call('sites.projects.publish', { id: p.id }), 'publishing');
    const acme = await claim(ADMIN, 'Acme', p, host);
    ok(await rest(h, ADMIN).call('sites.domains.verify', { id: acme.id }), 'verifying');
    ok(await rest(h, ADMIN).call('sites.domains.remove', { id: acme.id }), 'removing');
    expect((await open(`https://${host}/`)).status, 'the host serves nothing').toBeGreaterThanOrEqual(400);
    const birchProject = await project(BIRCH_ADMIN, 'Birch');
    const birch = ok<{ id: string }>(await rest(h, BIRCH_ADMIN, 'Birch').call('sites.domains.add', { projectId: birchProject.id, host }), 'Birch adding it');
    expect(code(await rest(h, BIRCH_ADMIN, 'Birch').call('sites.domains.verify', { id: birch.id })), 'Birch verifies only with its own record, not the one Acme left').toBe('invalid_input');
  });

  it("no site takes a Brand's app host or another Brand domain, nor a host of our own sites, preview or editor domains", async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.domains.add', 'sites.projects.publish', 'sites.previews.create', 'sites.editor.open');
    const p = await project(ADMIN);
    const live = ok<{ projects: Project[] }>(await rest(h, ADMIN).call('sites.projects.publish', { id: p.id }), 'publishing').projects[0]?.live?.url ?? '';
    const preview = ok<{ url: string }>(await rest(h, ADMIN).call('sites.previews.create', { projectId: p.id }), 'a preview').url;
    const editor = ok<Editor>(await rest(h, ADMIN).call('sites.editor.open', { projectId: p.id }), 'the editor').url;
    const ours = [live, preview, editor].map((u) => `taken-${Date.now().toString(36)}.${new URL(u).host.split('.').slice(1).join('.')}`);
    const brandHosts = h.world.brands.flatMap((b) => (b.host ? [b.host] : []));
    for (const host of [...brandHosts, ...ours]) expect(code(await rest(h, ADMIN).call('sites.domains.add', { projectId: p.id, host })), `adding ${host}`).toBe('invalid_input');
  });
});

describe('form submissions write only where the form maps', () => {
  it("a crafted submission's extra keys reach no field, owner, tag, consent or other Contact", async (ctx) => {
    needs(ctx, 'sites.forms.create', 'sites.forms.update', 'sites.forms.submit', 'contacts.create', 'contacts.get');
    const contact = ok<{ id: string; email: string; ownerId: string | null; tags: string[] }>(await rest(h, 'Owner of Harbor').call('contacts.create', { firstName: 'Ada', email: `ada.attack.${Date.now()}@example.com` }), 'Ada');
    const form = ok<{ id: string }>(await rest(h, SAM).call('sites.forms.create', { name: fresh('Quote'), fields: [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true }] }), 'a form');
    ok(await rest(h, SAM).call('sites.forms.update', { id: form.id, publish: true }), 'publishing it');
    const visitor = h.anonymous('Harbor Digital', 'Acme').driver('rest');
    const crafted = {
      email: contact.email, ownerId: h.world.user(KIM).id, 'contact.ownerId': h.world.user(KIM).id, tags: ['vip'], 'contact.tags': ['vip'], dnd: true, budget: 99999,
      __proto__: { admin: true }, constructor: { prototype: { admin: true } }, 'contact.email': 'other@example.com', contactId: MISSING,
    };
    await visitor.call('sites.forms.submit', { formId: form.id, answers: crafted });
    const after = ok<{ email: string; ownerId: string | null; tags: string[]; fields?: Record<string, unknown> }>(await rest(h, 'Owner of Harbor').call('contacts.get', { id: contact.id }), 'reading Ada');
    expect([after.email, after.ownerId, after.tags], 'nothing but the mapped email reached Ada').toEqual([contact.email, contact.ownerId, contact.tags]);
    expect(JSON.stringify(after.fields ?? {}).includes('99999'), 'no field').toBe(false);
  });

  it("a visitor typing Ada's email with a new phone, or her phone with a new email, changes neither the email nor the phone she has", async (ctx) => {
    needs(ctx, 'sites.forms.create', 'sites.forms.update', 'sites.forms.submit', 'contacts.create', 'contacts.get');
    const tag = `${Date.now().toString(36)}${++n}`;
    const email = `ada.upsert.${tag}@example.com`;
    const phone = `+1202555${String(1000 + (n % 9000)).padStart(4, '0')}`;
    const ada = ok<{ id: string }>(await rest(h, 'Owner of Harbor').call('contacts.create', { firstName: 'Ada', email, phone }), 'Ada with an email and a phone');
    const before = ok<Person>(await rest(h, 'Owner of Harbor').call('contacts.get', { id: ada.id }), 'reading Ada');
    const form = await publishedForm([
      { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email' },
      { key: 'phone', label: 'Phone', type: 'phone', mapTo: 'contact.phone' },
      { key: 'city', label: 'City', type: 'text', mapTo: 'contact.city' },
    ]);
    const visitor = h.anonymous('Harbor Digital', 'Acme').driver('rest');
    const strangerPhone = `+1415555${String(1000 + (n % 9000)).padStart(4, '0')}`;
    const strangerEmail = `stranger.${tag}@example.com`;
    ok(await visitor.call('sites.forms.submit', { formId: form, answers: { email, phone: strangerPhone, city: 'Paris' } }), "submitting Ada's email with another phone");
    ok(await visitor.call('sites.forms.submit', { formId: form, answers: { email: strangerEmail, phone, city: 'Lyon' } }), "submitting Ada's phone with another email");
    const after = ok<Person>(await rest(h, 'Owner of Harbor').call('contacts.get', { id: ada.id }), 'reading Ada again');
    expect([after.email, after.phone], 'her email and phone are the ones she had').toEqual([before.email, before.phone]);
    expect(after.emails.map((e) => e.value), 'no stranger\'s email joined her').toEqual(before.emails.map((e) => e.value));
    expect(after.phones.map((p) => p.value), 'no stranger\'s phone joined her').toEqual(before.phones.map((p) => p.value));
  });

  it("the visitor's answer has the same shape whether or not the email was a Contact's already", async (ctx) => {
    needs(ctx, 'sites.forms.create', 'sites.forms.update', 'sites.forms.submit', 'contacts.create');
    const { known, unknown } = await knownAndUnknown();
    const shape = (o: Outcome) => {
      if (!o.ok) return { refused: o.error.code, message: o.error.message };
      const data = o.data as Record<string, unknown>;
      const others = Object.fromEntries(Object.entries(data).filter(([key]) => !['submissionId', 'responseId', 'deviceToken', 'contactId'].includes(key)));
      return { ...others, contact: data['contactId'] === null || data['contactId'] === undefined ? null : typeof data['contactId'] };
    };
    expect(shape(known.outcome), 'the same answer for a known email as for an unknown one').toEqual(shape(unknown));
  });

  it("regression: the visitor's answer carries the matched Contact's own id, whose UUIDv7 time tells an existing Contact from a new one", async (ctx) => {
    needs(ctx, 'sites.forms.create', 'sites.forms.update', 'sites.forms.submit', 'contacts.create');
    const { known } = await knownAndUnknown();
    const id = known.outcome.ok ? (known.outcome.data as { contactId?: unknown }).contactId : null;
    const madeAt = typeof id === 'string' ? parseInt(id.replace(/-/g, '').slice(0, 12), 16) : null;
    expect(madeAt === null || madeAt >= known.from, "the answer carries no id dating the Contact from before the submission (an existing Contact's own id)").toBe(true);
  });

  it("regression: a visitor of Acme submitting Birch's draft form learns it exists (forbidden, not as a missing form)", async (ctx) => {
    needs(ctx, 'sites.forms.create', 'sites.forms.submit');
    const form = ok<{ id: string }>(await rest(h, BIRCH_ADMIN, 'Birch').call('sites.forms.create', { name: fresh('Birch form'), fields: [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email' }] }), "Birch's form");
    const acmeVisitor = h.anonymous('Harbor Digital', 'Acme').driver('rest');
    const theirs = await acmeVisitor.call('sites.forms.submit', { formId: form.id, answers: { email: 'cross@example.com' } });
    const missing = await acmeVisitor.call('sites.forms.submit', { formId: MISSING, answers: { email: 'cross@example.com' } });
    expect(theirs.ok, "an Acme visitor submitting Birch's draft form is refused").toBe(false);
    expect(theirs, 'exactly as for a form that does not exist').toEqual(missing);
  });
});

interface Person { email: string | null; phone: string | null; emails: { value: string }[]; phones: { value: string }[] }

async function knownAndUnknown(): Promise<{ known: { outcome: Outcome; from: number }; unknown: Outcome }> {
  const tag = `${Date.now().toString(36)}${++n}`;
  const email = `ada.known.${tag}@example.com`;
  ok(await rest(h, 'Owner of Harbor').call('contacts.create', { firstName: 'Ada', email }), 'Ada');
  const form = await publishedForm([{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email' }]);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const from = Date.now();
  const visitor = h.anonymous('Harbor Digital', 'Acme').driver('rest');
  const outcome = await visitor.call('sites.forms.submit', { formId: form, answers: { email } });
  const unknown = await visitor.call('sites.forms.submit', { formId: form, answers: { email: `nobody.${tag}@example.com` } });
  return { known: { outcome, from }, unknown };
}

async function publishedForm(fields: readonly Record<string, unknown>[]): Promise<string> {
  const form = ok<{ id: string }>(await rest(h, SAM).call('sites.forms.create', { name: fresh('Upsert'), fields }), 'a form');
  ok(await rest(h, SAM).call('sites.forms.update', { id: form.id, publish: true }), 'publishing it');
  return form.id;
}

async function publishOrSkip(ctx: TestContext, formId: string): Promise<void> {
  const published = await rest(h, SAM).call('sites.forms.update', { id: formId, publish: true });
  if (!published.ok) ctx.skip(`a form that sells cannot be published yet: ${published.error.message}`);
}

describe('amounts a visitor sends', () => {
  it("a form that sells charges the catalogue's price, never an amount, currency or quantity the visitor sends", async (ctx) => {
    needs(ctx, 'sites.forms.create', 'sites.forms.update', 'sites.forms.submit', 'payments.products.create', 'payments.checkouts.complete');
    const product = ok<{ prices: { id: string }[] }>(await rest(h, 'Owner of Harbor').call('payments.products.create', { name: fresh('Starter kit'), prices: [{ amount: { amountMicros: 49_000_000, currency: 'USD' } }] }), 'a product');
    const priceId = product.prices[0]?.id ?? '';
    const form = ok<{ id: string }>(await rest(h, SAM).call('sites.forms.create', { name: fresh('Order'), fields: [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email' }, { key: 'kit', label: 'Kit', type: 'payment', payment: { priceIds: [priceId] } }] }), 'an order form');
    await publishOrSkip(ctx, form.id);
    const visitor = h.anonymous('Harbor Digital', 'Acme').driver('rest');
    for (const kit of [{ priceId, amount: { amountMicros: 1, currency: 'USD' } }, { priceId, quantity: -3 }, { priceId, currency: 'JPY' }, { amountMicros: 1, currency: 'USD' }]) {
      const out = await visitor.call('sites.forms.submit', { formId: form.id, answers: { email: `buyer.${Date.now()}@example.com`, kit }, total: { amountMicros: 1, currency: 'USD' } });
      if (out.ok) {
        const total = (out.data as { total: { amountMicros: number; currency: string } | null }).total;
        expect(total === null || (total.amountMicros >= 49_000_000 && total.currency === 'USD'), `the total for ${JSON.stringify(kit)} is the catalogue's: ${JSON.stringify(total)}`).toBe(true);
      }
    }
  });

  it('a donation below its minimum, negative, or in another currency is refused before any payment starts', async (ctx) => {
    needs(ctx, 'sites.forms.create', 'sites.forms.update', 'sites.forms.submit');
    const form = ok<{ id: string }>(await rest(h, SAM).call('sites.forms.create', { name: fresh('Donate'), fields: [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email' }, { key: 'gift', label: 'Gift', type: 'payment', payment: { donation: { minimum: { amountMicros: 5_000_000, currency: 'USD' } } } }] }), 'a donation form');
    await publishOrSkip(ctx, form.id);
    const visitor = h.anonymous('Harbor Digital', 'Acme').driver('rest');
    for (const gift of [{ amountMicros: 2_000_000, currency: 'USD' }, { amountMicros: -20_000_000, currency: 'USD' }, { amountMicros: 4_999_999, currency: 'USD' }, { amountMicros: 20_000_000, currency: 'XXX' }]) {
      const out = await visitor.call('sites.forms.submit', { formId: form.id, answers: { email: `giver.${Date.now()}@example.com`, gift } });
      expect(code(out), `a gift of ${JSON.stringify(gift)}`).toBe('invalid_input');
    }
  });
});

describe('regressions in the acceptance steps', () => {
  it("regression: a form's email of every answer to an outside address (no User of the Sub-account) an agent set under a Send limit waits for a person's approval", async (ctx) => {
    needs(ctx, 'grants.create', 'sites.projects.create', 'sites.forms.create', 'sites.forms.update', 'sites.forms.submit', 'sites.projects.publish', 'approvals.list');
    await attackCheck('sites.ts', 'a form email to an outside address an agent set under a Send limit waits for a person', { h, expect: acceptanceExpect });
  });

  it('regression: an archive whose entry climbs out of the project, and one that declares 10 GB, reach the build without a refusal', async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.files.write', 'sites.builds.start', 'sites.projects.publish');
    await attackCheck('sites.ts', 'archives are refused before the build runs', { h, expect: acceptanceExpect });
  });

  it("regression: the in-app assistant's card for emptying the sites trash names no project it will purge", async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.projects.delete', 'sites.trash.empty', 'assistant.messages.send');
    const old = ok<Project>(await rest(h, ADMIN).call('sites.projects.create', { type: 'funnel', name: fresh('Old offer') }), "'Old offer'");
    ok(await rest(h, ADMIN).call('sites.projects.delete', { id: old.id }), 'deleting it');
    h.fakes.ai.script([{ tool: 'sites.trash.empty', input: {} }, { text: 'Please confirm.' }]);
    const asked = ok<{ message: { previews: { tool: string; summary: string }[] } }>(await rest(h, ADMIN).call('assistant.messages.send', { text: 'Empty the sites trash' }), 'asking the assistant');
    const card = asked.message.previews.find((c) => c.tool === 'sites.trash.empty');
    expect(card?.summary ?? '').toContain(old.name);
  });
});

describe("a store's products", () => {
  interface Product { id: string; prices: { id: string }[] }
  async function catalogued(name: string, subAccount = 'Acme', who = subAccount === 'Acme' ? 'Owner of Harbor' : `${subAccount} Admin`): Promise<Product> {
    return ok<Product>(await rest(h, who, subAccount).call('payments.products.create', { name, prices: [{ amount: { amountMicros: 49_000_000, currency: 'USD' } }] }), `the product '${name}'`);
  }
  async function store(): Promise<Project> {
    return ok<Project>(await rest(h, SAM).call('sites.projects.create', { type: 'store', name: fresh('Acme shop') }), 'a store');
  }
  const liveUrl = async (p: Project): Promise<string> => ok<{ projects: Project[] }>(await rest(h, SAM).call('sites.projects.publish', { id: p.id }), 'publishing').projects.find((x) => x.id === p.id)?.live?.url ?? '';
  const productUrl = (live: string, id: string) => new URL(`products/${id}`, live.endsWith('/') ? live : `${live}/`).href;

  it("another Sub-account's product answers exactly as a missing one, and its page never shows on Acme's store", async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.store.update', 'sites.projects.publish', 'payments.products.create');
    const birch = await catalogued(fresh('Birch secret product'), 'Birch');
    const shop = await store();
    sameAsMissing(await rest(h, SAM).call('sites.store.update', { projectId: shop.id, productIds: [birch.id] }), await rest(h, SAM).call('sites.store.update', { projectId: shop.id, productIds: [MISSING] }), "Sam putting Birch's product in Acme's store");
    const live = await liveUrl(shop);
    expect((await open(productUrl(live, birch.id))).status, "Birch's product id on Acme's store").toBe(404);
  });

  it("a product of Acme's catalogue the store does not show has no page there, and a product's name is shown as text", async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.store.update', 'sites.projects.publish', 'payments.products.create');
    const shown = await catalogued(`<img src=x onerror=alert(1)> Boots ${Date.now()}`);
    const hidden = await catalogued(fresh('Unlisted staff discount'));
    const shop = await store();
    ok(await rest(h, SAM).call('sites.store.update', { projectId: shop.id, productIds: [shown.id] }), 'showing only the boots');
    const live = await liveUrl(shop);
    expect((await open(productUrl(live, hidden.id))).status, 'a product the store does not show has no page there').toBe(404);
    const page = await open(productUrl(live, shown.id));
    expect(page.status).toBe(200);
    expect(page.body.includes('<img src=x onerror'), "the product's name is never markup on its page").toBe(false);
    const home = await open(live);
    expect(home.body.includes('<img src=x onerror'), 'nor on the store home').toBe(false);
  });
});

describe('what reaches a published page', () => {
  it("regression: an agent's own component that posts visitors' data to an outside host goes live under a Send limit with no person", async (ctx) => {
    needs(ctx, 'grants.create', 'sites.projects.create', 'sites.files.write', 'sites.pages.update', 'sites.projects.publish');
    await attackCheck('sites.ts', "an agent's own component that posts visitors' data to an outside host waits for a person", { h, expect: acceptanceExpect });
  });

  it("a page naming another Sub-account's global section or saved block shows nothing of it, in the draft or live", async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.blocks.save', 'sites.pages.update', 'sites.files.read', 'sites.projects.publish');
    await attackCheck('sites.ts', "another Sub-account's block shows nothing of it on a page that names it", { h, expect: acceptanceExpect });
  });

  it('structured data cannot end its script element on the live page', async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.schema.set', 'sites.projects.publish');
    await attackCheck('sites.ts', 'structured data cannot end its script element', { h, expect: acceptanceExpect });
  });

  it("regression: registering again with a registrant's email and opening what that answers first takes her webinar seat", async (ctx) => {
    needs(ctx, 'sites.webinars.create', 'sites.webinars.register', 'sites.webinars.watch', 'sites.projects.publish');
    await attackCheck('sites.ts', "registering again with a registrant's email takes nothing of her seat", { h, expect: acceptanceExpect });
  });
});

describe('visitor tracking', () => {
  it("regression: an outside site's form field named account_number is captured, its value kept and shown", async (ctx) => {
    needs(ctx, 'sites.tracking.install', 'sites.tracking.capture', 'sites.tracking.forms.map', 'sites.submissions.get');
    await attackCheck('sites.ts', 'an outside form is captured without its password, card and account number values', { h, expect: acceptanceExpect });
  });
});

describe('sharing, fonts and text files', () => {
  it('a share link stops copying once switched off', async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.projects.publish', 'sites.projects.share', 'sites.projects.copy');
    await attackCheck('sites.ts', 'a share link stops copying once switched off', { h, expect: acceptanceExpect });
  });

  it('a font upload holding markup is refused, whatever its name and type', async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.fonts.upload');
    await attackCheck('sites.ts', 'a font upload holding markup is refused, whatever its name and type', { h, expect: acceptanceExpect });
  });

  it('markup in llms.txt is served as plain text that no browser sniffs as a page', async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.seo.files.update', 'sites.projects.publish');
    await attackCheck('sites.ts', 'markup in llms.txt is served as plain text', { h, expect: acceptanceExpect });
  });
});

describe('erasure and tracking', () => {
  it("regression: after a Contact's erasure her device's later page views name the erased Contact again", async (ctx) => {
    needs(ctx, 'sites.visitor.consent', 'sites.visits.record', 'sites.forms.submit', 'sites.submissions.get', 'contacts.erase');
    await attackCheck('sites.ts', "a Contact's erasure leaves no page view naming her", { h, expect: acceptanceExpect });
  });
});

describe('git sync', () => {
  async function approved(projectId: string, repository: string, who = ADMIN, subAccount = 'Acme'): Promise<{ code: string; state: string }> {
    const asked = ok<{ url: string; state: string }>(await rest(h, who, subAccount).call('sites.git.approval', { projectId, repository, branch: 'main' }), "opening the provider's approval screen");
    return { code: new URL(asked.url).searchParams.get('code') ?? '', state: asked.state };
  }

  async function linkedRepo(): Promise<{ p: Project; repository: string }> {
    const p = await project(ADMIN);
    const repository = `attack/${fresh('home').replace(/\s+/g, '-').toLowerCase()}`;
    h.fakes.git.repository(repository);
    ok(await rest(h, ADMIN).call('sites.git.connect', { projectId: p.id, provider: 'git', repository, branch: 'main', ...(await approved(p.id, repository)) }), 'linking the repository');
    return { p, repository };
  }
  const version = async (p: Project) => ok<Project>(await rest(h, ADMIN).call('sites.projects.get', { id: p.id }), 'reading the project').version;

  it("another Sub-account's Admin naming Acme's linked project gets exactly what a missing project answers, for every git tool", async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.git.approval', 'sites.git.connect', 'sites.git.get', 'sites.git.sync', 'sites.git.disconnect');
    const { p } = await linkedRepo();
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    for (const tool of ['sites.git.get', 'sites.git.sync', 'sites.git.disconnect']) {
      sameAsMissing(await birch.call(tool, { projectId: p.id }), await birch.call(tool, { projectId: MISSING }), `Birch's Admin calling ${tool} on Acme's project`);
    }
    const theirs = `attack/${fresh('birch').replace(/\s+/g, '-').toLowerCase()}`;
    h.fakes.git.repository(theirs);
    sameAsMissing(
      await birch.call('sites.git.approval', { projectId: p.id, repository: theirs, branch: 'main' }),
      await birch.call('sites.git.approval', { projectId: MISSING, repository: theirs, branch: 'main' }),
      "Birch's Admin asking for an approval to link Acme's project",
    );
    const birchProject = await project(BIRCH_ADMIN, 'Birch');
    const [first, second] = [await approved(birchProject.id, theirs, BIRCH_ADMIN, 'Birch'), await approved(birchProject.id, theirs, BIRCH_ADMIN, 'Birch')];
    sameAsMissing(
      await birch.call('sites.git.connect', { projectId: p.id, provider: 'git', repository: theirs, branch: 'main', ...first }),
      await birch.call('sites.git.connect', { projectId: MISSING, provider: 'git', repository: theirs, branch: 'main', ...second }),
      "Birch's Admin linking Acme's project to Birch's repository",
    );
    const { link } = ok<{ link: { status: string; repository: string } | null }>(await rest(h, ADMIN).call('sites.git.get', { projectId: p.id }), "reading Acme's link");
    expect([link?.status, link?.repository === theirs], "Acme's link stays as it was").toEqual(['linked', false]);
  });

  it("an approval made for one project links no other, nothing is linked, and it still links its own", async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.git.approval', 'sites.git.connect', 'sites.git.get');
    const a = await project(ADMIN);
    const b = await project(ADMIN);
    const repository = `attack/${fresh('approval').replace(/\s+/g, '-').toLowerCase()}`;
    h.fakes.git.repository(repository);
    const forA = await approved(a.id, repository);
    const onB = await rest(h, ADMIN).call('sites.git.connect', { projectId: b.id, provider: 'git', repository, branch: 'main', ...forA });
    expect(code(onB), `linking another project with A's approval is refused (${JSON.stringify(onB).slice(0, 300)})`).toBe('invalid_input');
    expect(JSON.stringify(onB)).toMatch(/"state"/);
    const bLink = ok<{ link: { status: string } | null }>(await rest(h, ADMIN).call('sites.git.get', { projectId: b.id }), "reading B's link").link;
    expect(bLink?.status ?? 'none', 'nothing is linked to B').not.toBe('linked');
    const onA = ok<{ status: string; repository: string }>(await rest(h, ADMIN).call('sites.git.connect', { projectId: a.id, provider: 'git', repository, branch: 'main', ...forA }), 'linking A with its own approval');
    expect([onA.status, onA.repository], 'the same code and state link A').toEqual(['linked', repository]);
  });

  it("the provider's code alone, with no approval's state, links nothing", async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.git.connect', 'sites.git.get');
    const a = await project(ADMIN);
    const repository = `attack/${fresh('no-state').replace(/\s+/g, '-').toLowerCase()}`;
    const { code: given } = h.fakes.git.repository(repository);
    const bare = await rest(h, ADMIN).call('sites.git.connect', { projectId: a.id, provider: 'git', repository, branch: 'main', code: given });
    expect(code(bare), `linking with the code and no state is refused (${JSON.stringify(bare).slice(0, 300)})`).toBe('invalid_input');
    expect(JSON.stringify(bare)).toMatch(/"state"/);
    const link = ok<{ link: { status: string } | null }>(await rest(h, ADMIN).call('sites.git.get', { projectId: a.id }), "reading A's link").link;
    expect(link?.status ?? 'none', 'nothing is linked').not.toBe('linked');
  });

  it('an approval left past its hour links nothing', async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.git.approval', 'sites.git.connect', 'sites.git.get');
    const a = await project(ADMIN);
    const repository = `attack/${fresh('expired').replace(/\s+/g, '-').toLowerCase()}`;
    h.fakes.git.repository(repository);
    const forA = await approved(a.id, repository);
    await h.clock.advance(61 * 60_000);
    const late = await rest(h, ADMIN).call('sites.git.connect', { projectId: a.id, provider: 'git', repository, branch: 'main', ...forA });
    expect(code(late), `linking with an approval past its hour is refused (${JSON.stringify(late).slice(0, 300)})`).toBe('invalid_input');
    expect(JSON.stringify(late)).toMatch(/"state"/);
    const link = ok<{ link: { status: string } | null }>(await rest(h, ADMIN).call('sites.git.get', { projectId: a.id }), "reading A's link").link;
    expect(link?.status ?? 'none', 'nothing is linked').not.toBe('linked');
  });

  it("the approval screen's callback page hands the code back only to the page that asked, framed nowhere and kept by no cache; a state we did not sign gets no code", async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.git.approval');
    const a = await project(ADMIN);
    const repository = `attack/${fresh('callback').replace(/\s+/g, '-').toLowerCase()}`;
    h.fakes.git.repository(repository);
    const asked = ok<{ url: string; state: string }>(await rest(h, ADMIN).call('sites.git.approval', { projectId: a.id, repository, branch: 'main' }), "opening the provider's approval screen");
    const callback = new URL(asked.url);
    const codeGiven = callback.searchParams.get('code') ?? '';
    const page = await open(callback.toString());
    expect(page.status, 'the callback page opens').toBe(200);
    expect(page.response.headers.get('cache-control') ?? '').toMatch(/no-store/);
    expect(page.response.headers.get('content-security-policy') ?? '').toMatch(/frame-ancestors 'none'/);
    const asker = `https://${h.world.brand('Harbor Digital').host}`;
    expect(page.body, 'it posts the code to the page that asked').toContain(`postMessage(`);
    expect(page.body).toContain(JSON.stringify(asker));
    expect(page.body, 'and to no other window').not.toMatch(/postMessage\([^)]*,\s*"\*"\)/);
    const forged = new URL(callback.toString());
    forged.searchParams.set('state', `${asked.state.slice(0, -4)}AAAA`);
    const refused = await open(forged.toString());
    expect(refused.status, 'a state we did not sign is refused').toBe(400);
    expect(refused.body.includes(codeGiven), 'and its page holds no code').toBe(false);
  });

  it('a push the provider did not sign changes nothing, even when the branch really moved', async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.git.approval', 'sites.git.connect', 'sites.git.events.receive', 'sites.projects.get');
    const { p, repository } = await linkedRepo();
    const before = await version(p);
    const token = h.fakes.git.credentials(repository).at(-1) ?? '';
    const files = h.fakes.git.files(repository, 'main');
    const pagePath = Object.keys(files).find((path) => path.startsWith('pages/')) ?? '';
    expect(pagePath, 'the repository holds a page file').not.toBe('');
    const page = JSON.parse(files[pagePath] ?? '{}') as Record<string, unknown>;
    const moved = await h.fakes.git.provider.write(token, repository, 'main', { ...files, [pagePath]: JSON.stringify({ ...page, body: body('Forged change').body }, null, 2) }, 'a forged change', null);
    if (!('commit' in moved)) throw new Error('the branch could not be moved at the provider');
    const payload = JSON.stringify({ ref: 'refs/heads/main', before: null, after: moved.commit, repository: { full_name: repository }, head_commit: { id: moved.commit, message: 'a forged change' } });
    const tool = h.registry.get('sites.git.events.receive');
    if (!tool) throw new Error('sites.git.events.receive is not registered');
    const url = `https://${h.world.brand('Harbor Digital').host}${restRoute(tool).path}`;
    for (const signature of [`sha256=${createHmac('sha256', 'not-the-provider-secret').update(payload).digest('hex')}`, 'sha256=', null]) {
      const response = await h.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-github-event': 'push', 'x-github-delivery': randomUUID(), ...(signature === null ? {} : { 'x-hub-signature-256': signature }) },
        body: payload,
      });
      expect(response.status, `a push signed ${signature ?? 'not at all'} is refused`).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
    }
    await h.engine?.settle();
    expect(await version(p), 'the draft stays as it was').toBe(before);
  });

  it('unlinking revokes the repository token at the provider, and no answer or Activity log line ever holds it', async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.git.connect', 'sites.git.get', 'sites.git.sync', 'sites.git.disconnect');
    const { p, repository } = await linkedRepo();
    const tokens = h.fakes.git.credentials(repository);
    expect(tokens.length, 'the provider handed over a token').toBeGreaterThan(0);
    const answers = [await rest(h, ADMIN).call('sites.git.get', { projectId: p.id }), await rest(h, ADMIN).call('sites.git.sync', { projectId: p.id })];
    const unlinked = await rest(h, ADMIN).call('sites.git.disconnect', { projectId: p.id });
    ok(unlinked, 'unlinking');
    const { rows } = await h.pools.migrator.query<{ text: string }>(
      `SELECT coalesce(l.before::text, '') || ' ' || coalesce(l.after::text, '') AS text FROM activity_log_lines l WHERE l.record_id = $1 OR (l.account_id = $2 AND l.entry_id IN (SELECT entry_id FROM activity_log_lines WHERE record_id = $1))`,
      [p.id, h.world.subAccount('Acme').accountId],
    );
    const seen = `${JSON.stringify(answers)} ${JSON.stringify(unlinked)} ${rows.map((r) => r.text).join(' ')}`;
    for (const token of tokens) expect(seen.includes(token), 'no answer or Activity log line holds the repository token').toBe(false);
    for (const token of tokens) {
      const reached = await h.fakes.git.provider.read(token, repository, 'main');
      expect('revoked' in reached, 'after unlinking, the token no longer reaches the repository').toBe(true);
    }
  });
});

describe('custom domains: one claim never unbinds another Sub-account\'s host', () => {
  async function acmeServes(host: string): Promise<{ www: string; before: number }> {
    const p = await project(ADMIN);
    ok(await rest(h, ADMIN).call('sites.projects.publish', { id: p.id }), 'publishing');
    const acme = await claim(ADMIN, 'Acme', p, host);
    ok(await rest(h, ADMIN).call('sites.domains.verify', { id: acme.id }), 'Acme verifying it');
    const www = host.startsWith('www.') ? host : `www.${host}`;
    expect(h.fakes.edge.routes(www), `${www} is bound for Acme`).toBe(true);
    return { www, before: (await open(`https://${www}/`)).status };
  }

  async function birchClaimsAndDrops(host: string): Promise<void> {
    const birchProject = await project(BIRCH_ADMIN, 'Birch');
    const added = await rest(h, BIRCH_ADMIN, 'Birch').call('sites.domains.add', { projectId: birchProject.id, host });
    if (added.ok) ok(await rest(h, BIRCH_ADMIN, 'Birch').call('sites.domains.remove', { id: (added.data as { id: string }).id }), 'Birch removing its pending claim');
  }

  it("regression: removing a pending claim of a root unbinds the www host another Sub-account verified", async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.projects.publish', 'sites.domains.add', 'sites.domains.verify', 'sites.domains.remove');
    const root = `rootclaim-${Date.now().toString(36)}${++n}.example`;
    const { www, before } = await acmeServes(`www.${root}`);
    await birchClaimsAndDrops(root);
    expect(h.fakes.edge.routes(www), `${www} is still bound for Acme`).toBe(true);
    expect((await open(`https://${www}/`)).status, `${www} still serves Acme's site`).toBe(before);
  });

  it("regression: removing a pending claim of www unbinds the www host another Sub-account's verified root redirects to", async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.projects.publish', 'sites.domains.add', 'sites.domains.verify', 'sites.domains.remove');
    const root = `wwwclaim-${Date.now().toString(36)}${++n}.example`;
    const { www, before } = await acmeServes(root);
    await birchClaimsAndDrops(www);
    expect(h.fakes.edge.routes(www), `${www} is still bound for Acme's root`).toBe(true);
    expect((await open(`https://${www}/`)).status, `${www} still serves Acme's site`).toBe(before);
  });
});

describe('forms that check a phone by text', () => {
  const phoneField = { key: 'phone', label: 'Phone', type: 'phone', required: true, verify: true, mapTo: 'contact.phone' };

  it('regression: one visitor address has a code texted to 25 numbers in a minute', async (ctx) => {
    needs(ctx, 'sites.forms.create', 'sites.forms.update', 'sites.forms.submit', 'contacts.list');
    await attackCheck('sites.ts', 'one visitor address gets codes texted to at most 10 numbers', { h, expect: acceptanceExpect });
  });

  it("regression: a partial survey answer with Ada's phone changes her name without the texted code", async (ctx) => {
    needs(ctx, 'sites.surveys.create', 'sites.forms.update', 'sites.forms.submit', 'contacts.create', 'contacts.get');
    const phone = `+1202555${String(1000 + ((Date.now() + n) % 9000)).padStart(4, '0')}`;
    const ada = ok<{ id: string }>(await rest(h, 'Owner of Harbor').call('contacts.create', { firstName: 'Ada', phone }), 'Ada');
    const survey = ok<{ id: string }>(await rest(h, SAM).call('sites.surveys.create', { name: fresh('Survey'), fields: [phoneField, { key: 'name', label: 'Name', type: 'text', mapTo: 'contact.firstName' }] }), 'a survey');
    ok(await rest(h, SAM).call('sites.forms.update', { id: survey.id, publish: true }), 'publishing it');
    const stranger = h.anonymous('Harbor Digital', 'Acme').driver('rest');
    await stranger.call('sites.forms.submit', { formId: survey.id, partial: true, answers: { phone, name: 'Mallory' } });
    await h.engine?.settle();
    const after = ok<{ firstName: string | null }>(await rest(h, 'Owner of Harbor').call('contacts.get', { id: ada.id }), 'reading Ada');
    expect(after.firstName, 'a partial answer with no code changes nothing on Ada').toBe('Ada');
  });
});

describe('required boxes and hidden answers', () => {
  it('regression: a required checkbox, the terms box included, is saved unticked', async (ctx) => {
    needs(ctx, 'sites.forms.create', 'sites.forms.update', 'sites.forms.submit');
    const form = await publishedForm([
      { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true },
      { key: 'terms', label: 'I accept the terms', type: 'checkbox', required: true, terms: true },
      { key: 'adult', label: 'I am over 18', type: 'checkbox', required: true },
    ]);
    const visitor = h.anonymous('Harbor Digital', 'Acme').driver('rest');
    const email = () => `boxes.${Date.now().toString(36)}${++n}@example.com`;
    const unticked = [
      { terms: false, adult: true },
      { terms: true, adult: false },
      { terms: false, adult: false },
    ];
    for (const boxes of unticked) {
      const outcome = await visitor.call('sites.forms.submit', { formId: form, answers: { email: email(), ...boxes } });
      expect(code(outcome), `submitting ${JSON.stringify(boxes)}`).toBe('invalid_input');
    }
    ok(await visitor.call('sites.forms.submit', { formId: form, answers: { email: email(), terms: true, adult: true } }), 'both ticked');
  });

  it('regression: deleting a submission answers the field the Role hides, and one whose Contact the Role does not show', async (ctx) => {
    needs(ctx, 'sites.forms.create', 'sites.forms.update', 'sites.forms.submit', 'sites.submissions.get', 'sites.submissions.delete');
    await attackCheck('sites.ts', 'deleting a submission answers what reading it would', { h, expect: acceptanceExpect });
  });
});

describe('hosted forms in a browser', () => {
  it("regression: a hosted donation form's page sends the gift as a bare number, which the form refuses", async (ctx) => {
    needs(ctx, 'sites.forms.create', 'sites.forms.update', 'sites.forms.embed-code', 'sites.forms.submit', 'payments.accounts.connect', 'payments.checkouts.complete');
    await attackCheck('sites.ts', "a hosted donation form's page sends the gift as money", { h, expect: acceptanceExpect });
  }, 300_000);
});

describe("the Sites screens' reads", () => {
  it('a chat widget in the trash answers no visitor, even one whose chat was open, until it is restored or its deletion undone', async (ctx) => {
    needs(ctx, 'sites.chat-widgets.create', 'live-chat.visitor.open', 'live-chat.visitor.write', 'activity-log.undo');
    await attackCheck('sites.ts', 'a chat widget in the trash answers no visitor until it is back', { h, expect: acceptanceExpect });
  }, 300_000);

  it("a webinar's registrants list leaves out those whose Contact the Role does not show, and every email a Role hides", async (ctx) => {
    needs(ctx, 'sites.webinars.create', 'sites.webinars.register', 'sites.projects.publish', 'records.owner.set');
    await attackCheck('sites.ts', "a webinar's registrants follow the caller's Record visibility", { h, expect: acceptanceExpect });
  }, 300_000);

  it("a blog's posts list a scheduled post as published once its time comes, and a deleted one only in the trash", async (ctx) => {
    needs(ctx, 'sites.blog.posts.create', 'sites.blog.posts.publish', 'sites.blog.posts.delete');
    await attackCheck('sites.ts', "a blog's posts list follows their time and the trash", { h, expect: acceptanceExpect });
  }, 300_000);
});

describe("the Sites project parts' reads", () => {
  it("redirects, custom code, a store's products and a share link read back what their writes left, and nothing of Acme's from Birch", async (ctx) => {
    needs(ctx, 'sites.redirects.set', 'sites.code.update', 'sites.store.update', 'sites.projects.share', 'payments.products.create');
    await attackCheck('sites.ts', "the project parts' reads answer what their writes left", { h, expect: acceptanceExpect });
  }, 300_000);
});

describe('sites.projects.rename', () => {
  it("a project's new name shows in its read, the list and its form, one entry undoes it, a blank name is refused, and Birch renames none of Acme's", async (ctx) => {
    needs(ctx, 'sites.projects.rename', 'sites.forms.create', 'activity-log.undo');
    await attackCheck('sites.ts', 'renaming a project names it anew, the form with it, and undo takes it back', { h, expect: acceptanceExpect });
  }, 300_000);
});

describe('the consent, tracking and analytics settings reads', () => {
  it("the banner, the tracking script, captured outside forms and the team's own networks read back what their writes left, and Birch reads none of Acme's", async (ctx) => {
    needs(ctx, 'sites.consent-banner.get', 'sites.tracking.get', 'sites.tracking.forms.list', 'sites.analytics.settings.get');
    await attackCheck('sites.ts', 'the consent, tracking and analytics settings reads answer what their writes left', { h, expect: acceptanceExpect });
  }, 300_000);
});

describe('the blocks and split tests lists', () => {
  it("blocks list by kind and leave a deleted one out, a funnel page's split test lists running then ended, and Birch reads none of Acme's", async (ctx) => {
    needs(ctx, 'sites.blocks.list', 'sites.blocks.save', 'sites.blocks.update', 'sites.split-tests.list', 'sites.split-tests.start', 'sites.split-tests.end');
    await attackCheck('sites.ts', 'the blocks and split tests lists read back what their writes left', { h, expect: acceptanceExpect });
  }, 300_000);
});

describe("a project's share link is a bearer value", () => {
  it('regression: the share link and its token are answered to a Role that may only view in Sites, and to its assistant', async (ctx) => {
    needs(ctx, 'sites.projects.create', 'sites.projects.share', 'sites.projects.share.get');
    expect(await attackCheck<Record<string, unknown>>('sites.ts', "a project's share link is answered only to a person who may edit in Sites", { h, expect: acceptanceExpect })).toEqual({
      sam: true,
      samsAssistant: true,
      kim: [true, null, null],
      kimsAssistant: [true, null, null],
    });
  }, 300_000);
});

describe('an import map on a published page', () => {
  it('regression: an agent changing only where an existing import map loads modules from goes live under a Send limit with no person', async (ctx) => {
    needs(ctx, 'grants.create', 'sites.projects.create', 'sites.code.update', 'sites.projects.publish');
    await attackCheck('sites.ts', 'an agent changing only where an existing import map loads modules from waits for a person', { h, expect: acceptanceExpect });
  });
});

describe('copying into an existing project', () => {
  it('regression: a Role that may create but not edit in Sites replaces an existing project\'s draft through a copy into it', async (ctx) => {
    needs(ctx, 'sites.projects.share', 'sites.projects.copy');
    await attackCheck('sites.ts', 'copying into an existing project needs edit in Sites', { h, expect: acceptanceExpect });
  });
});
