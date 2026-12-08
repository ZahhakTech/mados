// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createPublicKey, randomUUID, verify } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as B from '../contracts/brands.ts';
import type { In } from '../contracts/shared.ts';
import { ADMIN, OWNER, P, USER, account, as, fresh, sub } from '../_support/platform.ts';
import { C, R, approvalOf, call, done, entries, forbidden, many, mentions, poll, refused, userId, withRole } from '../_support/steps.ts';

const HELP = { source: "app.slot('menu-link', { label: 'Help', url: 'https://help.harbor.example' });", slots: [{ slot: 'menu-link', label: 'Help' }] };

async function script(h: Harness, expect: Expect, name: string, extra: Partial<In<typeof P.ScriptCreate>> = {}) {
  return done(expect, account(h, OWNER), P.ScriptCreate, { name: fresh(name), ...HELP, ...extra }, `publishing the script '${name}'`);
}

async function runsIn(h: Harness, expect: Expect, id: string, subAccount: string): Promise<boolean> {
  const list = await done(expect, as(h, `${subAccount} Admin`, subAccount), P.ScriptList, {}, `the scripts that run in ${subAccount}`);
  return list.scripts.find((s) => s.id === id)?.runsHere ?? false;
}

const off = (h: Harness, expect: Expect, id: string) => done(expect, account(h, OWNER), P.ScriptSwitches, { id, on: false }, 'turning the script off');
const allOn = (h: Harness, expect: Expect) => done(expect, account(h, OWNER), P.ScriptSwitches, { on: true }, 'turning scripts back on');
const harbor = (h: Harness) => h.world.brand('Harbor Digital').id;

const toolsScript = (scopes: string[], hosts: string[] = []) => ({ source: 'app.ready();', scopes, hosts, slots: [] });

const linkScript = (label: string) => ({ source: `mados.slots.add({ id: 'help', slot: 'menu-link', label: ${JSON.stringify(label)}, url: 'https://help.harbor.example' });`, slots: [{ slot: 'menu-link', label }] });

async function tab(h: Harness, who: string): Promise<BrowserPage> {
  const browser = await h.browser();
  const page = await browser.page({ as: who, subAccount: 'Acme' });
  await page.goto(browser.path('Acme', 'contacts'));
  return page;
}

async function shows(page: BrowserPage, label: string, ms: number): Promise<boolean> {
  return page.getByText(label, { exact: true }).first().waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false);
}

type Box = { x: number; y: number; width: number; height: number };
type Dom = { document: { elementFromPoint(x: number, y: number): unknown } };
type El = { getBoundingClientRect(): Box; contains(other: unknown): boolean };

async function uncovered(locator: ReturnType<BrowserPage['locator']>): Promise<boolean> {
  await locator.scrollIntoViewIfNeeded({ timeout: 2_000 }).catch(() => undefined);
  return locator.evaluate((node) => {
    const el = node as unknown as El;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const top = (globalThis as unknown as Dom).document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return top !== null && el.contains(top);
  });
}

export const uses: BindingFile['uses'] = {
  'platform.scripts.publish.ac1': ['scripts.list'],
  'platform.scripts.publish.ac4': ['scripts.create', 'scripts.list'],
  'platform.scripts.switches.ac1': ['scripts.create', 'scripts.list'],
  'platform.scripts.switches.ac3': ['scripts.create', 'scripts.list'],
  'platform.scripts.switches.ac5': ['scripts.create', 'scripts.list'],
  'platform.scripts.switches.ac6': ['scripts.create', 'scripts.list', 'activity-log.list', 'activity-log.undo'],
  'platform.css.scoped.ac5': ['activity-log.undo'],
  'platform.css.scoped.ac2': ['contacts.create', 'records.bulk.start', 'needs-attention.list'],
  'platform.scripts.publish.ac5': ['scripts.list'],
  'platform.scripts.publish.ac6': ['scripts.list'],
  'platform.scripts.switches.ac2': ['scripts.list', 'scripts.tools.call', 'contacts.list'],
  'platform.scripts.sandbox.ac3': ['scripts.list'],
  'platform.scripts.sandbox.ac4': ['scripts.list', 'scripts.tools.call', 'records.bulk.start', 'approvals.decide', 'contacts.create', 'contacts.list'],
  'platform.scripts.sandbox.ac5': ['scripts.list'],
  'platform.scripts.sandbox.ac6': ['scripts.list'],
  'platform.scripts.sandbox.ac7': ['scripts.list'],
  'platform.scripts.sandbox.ac1': ['scripts.create', 'scripts.tools.call', 'contacts.list', 'records.notes.create'],
  'platform.scripts.sandbox.ac2': ['scripts.create', 'scripts.tools.call', 'contacts.list'],
  'platform.scripts.identity.ac1': ['scripts.create', 'scripts.identity.assert'],
  'platform.scripts.identity.ac2': ['scripts.create', 'scripts.identity.assert'],
  'platform.scripts.identity.ac3': ['scripts.create', 'scripts.identity.assert'],
  'platform.scripts.identity.ac4': ['scripts.create', 'scripts.identity.assert', 'scripts.identity.keys'],
  'platform.scripts.switches.ac4': ['scripts.create', 'scripts.list', 'scripts.blocked-hosts.set', 'needs-attention.list'],
};

function checkToken(token: string, keys: readonly { kid: string }[], issuer: string, at: number): string {
  const [head = '', body = '', signature = ''] = token.split('.');
  const header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8')) as { kid?: string; alg?: string };
  const key = keys.find((k) => k.kid === header.kid);
  if (!key || header.alg !== 'EdDSA') return `no published key ${String(header.kid)} for ${String(header.alg)}`;
  if (!verify(null, Buffer.from(`${head}.${body}`), createPublicKey({ key: key as never, format: 'jwk' }), Buffer.from(signature, 'base64url'))) return 'bad signature';
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { iss?: unknown; exp?: unknown };
  if (claims.iss !== issuer) return `issuer ${String(claims.iss)}`;
  if (typeof claims.exp !== 'number' || at / 1000 >= claims.exp) return 'expired';
  return 'ok';
}

function claimsOf(token: string): Record<string, unknown> {
  const parts = token.split('.');
  const part = (parts.length === 3 ? parts[1] : parts[0]) ?? '';
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
}

function probe(code: string, scopes: string[] = [], extra: { slot: string; label: string }[] = []) {
  const source = `Promise.resolve().then(async () => { ${code} }).then((r) => String(r), (e) => 'threw ' + String(e && e.name)).then((r) => mados.slots.add({ id: 'probe', slot: 'menu-link', label: 'Probe ' + r }));`;
  return { source, scopes, hosts: [], slots: [{ slot: 'menu-link', label: 'Probe' }, ...extra] };
}

async function probed(page: BrowserPage, ms = 20_000): Promise<string> {
  const link = page.getByTestId('script-menu-links').getByText(/^Probe /).first();
  return link.innerText({ timeout: ms }).then((t) => t.replace(/^Probe /, '').trim(), () => '(no probe shown)');
}

const REACH = `
  const out = [];
  try { out.push('page:' + window.parent.document.title.length); } catch (e) { out.push('page:blocked'); }
  try { out.push('top:' + window.top.location.href.length); } catch (e) { out.push('top:blocked'); }
  try { out.push('cookie:' + (document.cookie ? 'some' : 'none')); } catch (e) { out.push('cookie:blocked'); }
  try { out.push('storage:' + localStorage.length); } catch (e) { out.push('storage:blocked'); }
  return out.join(' ');`;

export default {
  'platform.scripts.sandbox.ac1': async ({ h, expect }) => {
    const s = await script(h, expect, 'tools', toolsScript(['contacts.view', 'notes.create']));
    try {
      const direct = await done(expect, as(h, USER), C.ContactList, { limit: 50 }, 'Sam lists Contacts himself');
      const through = (await done(expect, as(h, USER), P.ScriptToolCall, { scriptId: s.id, name: 'contacts.list', input: { limit: 50 } }, "'tools' lists Contacts while Sam is on Acme's Contacts list")) as { result?: { contacts?: { id: string }[] } };
      expect.equal((through.result?.contacts ?? []).map((c) => c.id), direct.contacts.map((c) => c.id), 'it gets the Contacts Sam can see');
      const contact = direct.contacts[0];
      if (!contact) throw new Error('Sam sees no Contact in Acme to add a note to');
      const added = (await done(expect, as(h, USER), P.ScriptToolCall, { scriptId: s.id, name: R.NoteCreate.name, input: { recordIds: [contact.id], body: fresh('Called back') } }, "'tools' adds a note for Sam")) as { result?: { id?: string } };
      const noteId = added.result?.id;
      if (!noteId) throw new Error(`the note 'tools' added has no id: ${JSON.stringify(added)}`);
      const sams = (await entries(h, noteId)).filter((e) => e.principalKind === 'user' && e.principalId === userId(h, USER));
      expect.equal(sams.length, 1, 'the note has one Activity log entry, with Sam acting');
      const named = await h.pools.migrator.query<{ n: string }>(
        "SELECT count(*) AS n FROM activity_log e WHERE e.id = $1 AND (e.action = 'scripts.tools.call' OR to_jsonb(e)::text LIKE '%' || $2 || '%')",
        [sams[0]?.id, s.id],
      );
      expect.ok(Number(named.rows[0]?.n ?? 0) === 1, `the entry shows Sam acting through 'tools': ${JSON.stringify(sams[0])}`);
    } finally {
      await off(h, expect, s.id);
    }
  },

  'platform.scripts.sandbox.ac2': async ({ h, expect }) => {
    const s = await script(h, expect, 'tools', toolsScript(['contacts.view']));
    try {
      await withRole(h, 'Kim', { rights: { contacts: ['view'] }, onlyAssigned: true, hiddenFields: ['budget'] }, async () => {
        const kim = userId(h, 'Kim');
        const through = (await done(expect, as(h, 'Kim'), P.ScriptToolCall, { scriptId: s.id, name: 'contacts.list', input: { limit: 200 } }, "'tools' lists Contacts for Kim")) as {
          result?: { contacts?: { id: string; ownerId: string | null; followerIds: string[]; fields: Record<string, unknown> }[] };
        };
        const got = through.result?.contacts ?? [];
        expect.ok(got.every((c) => c.ownerId === kim || c.followerIds.includes(kim)), 'only Contacts Kim owns or follows come back');
        expect.ok(got.every((c) => !('budget' in c.fields)), 'without Budget');
      });
    } finally {
      await off(h, expect, s.id);
    }
  },

  'platform.scripts.identity.ac1': async ({ h, expect }) => {
    const s = await script(h, expect, 'chat', toolsScript([], ['chat.harbor.example']));
    try {
      const asked = await done(expect, as(h, USER), P.ScriptIdentity, { scriptId: s.id, host: 'chat.harbor.example' }, "'chat' asks for a token for its host");
      const left = Date.parse(asked.expiresAt) - h.clock.now();
      expect.ok(left > 0 && left <= 60_000 + 1_000, `it is valid for 60 seconds, got ${Math.round(left / 1000)} s`);
      const claims = JSON.stringify(claimsOf(asked.token));
      expect.ok(!claims.includes(userId(h, USER)), "Sam is named by a pseudonymous id, not his own");
      expect.ok(claims.includes(sub(h, 'Acme')), 'it names Acme');
      expect.ok(claims.includes(h.world.brand('Harbor Digital').id), 'and the Brand');
    } finally {
      await off(h, expect, s.id);
    }
  },

  'platform.scripts.identity.ac2': async ({ h, expect }) => {
    const s = await script(h, expect, 'chat', toolsScript([], ['chat.harbor.example']));
    try {
      const asked = await done(expect, as(h, USER), P.ScriptIdentity, { scriptId: s.id, host: 'chat.harbor.example' }, "'chat', without the profile scope, asks for a token");
      const user = h.world.user(USER);
      const claims = JSON.stringify(claimsOf(asked.token));
      expect.ok(!claims.includes(user.email) && !claims.includes(`"${user.name}"`), 'the token has no name or email');
    } finally {
      await off(h, expect, s.id);
    }
  },

  'platform.scripts.identity.ac4': async ({ h, expect }) => {
    const s = await script(h, expect, 'chat', toolsScript([], ['chat.harbor.example']));
    try {
      const asked = await done(expect, as(h, USER), P.ScriptIdentity, { scriptId: s.id, host: 'chat.harbor.example' }, "'chat' asks for a token for Sam");
      const published = await done(expect, h.anonymous('Harbor Digital').driver('rest'), P.ScriptIdentityKeys, {}, "the Brand's published keys, read on its host with no session");
      expect.equal(published.brandId, harbor(h), "they are Harbor Digital's");
      const issuer = `brand:${harbor(h)}`;
      const issued = Date.parse(asked.expiresAt) - 60_000;
      expect.equal(checkToken(asked.token, published.keys, issuer, issued + 1_000), 'ok', 'the token checks out against them when fresh');
      expect.equal(checkToken(asked.token, published.keys, issuer, issued + 61_000), 'expired', 'at 61 seconds old the check fails as expired');
    } finally {
      await off(h, expect, s.id);
    }
  },

  'platform.scripts.switches.ac4': async ({ h, expect }) => {
    const host = `widget-${randomUUID().slice(0, 8)}.chat-vendor.example`;
    const s = await script(h, expect, 'chat', { hosts: [host], scopes: [] });
    const operator = h.operator('Harbor').driver('internal');
    try {
      expect.ok(await runsIn(h, expect, s.id, 'Acme'), "'chat' runs in Acme while its host is not blocked");
      await done(expect, operator, P.BlockedHostSet, { host, blocked: true, reason: 'Serves malware' }, "an Operator puts the host 'chat' loads on our blocklist");
      expect.ok(!(await runsIn(h, expect, s.id, 'Acme')), "when Acme's app loads, 'chat' does not run");
      const items = (await done(expect, account(h, OWNER), P.NeedsAttentionList, {}, "the Owner's Needs attention")).items;
      expect.ok(items.some((i) => `${i.title} ${i.detail ?? ''}`.includes(host)), `Needs attention names the blocked host: ${JSON.stringify(items.map((i) => i.title))}`);
    } finally {
      await call(operator, P.BlockedHostSet, { host, blocked: false });
      await off(h, expect, s.id);
    }
  },

  'platform.scripts.identity.ac3': async ({ h, expect }) => {
    const s = await script(h, expect, 'chat', toolsScript([], ['chat.harbor.example']));
    try {
      refused(expect, await call(as(h, USER), P.ScriptIdentity, { scriptId: s.id, host: 'other.example' }), 'invalid_input', "'chat' asks for a token for a host it does not list", 'host');
    } finally {
      await off(h, expect, s.id);
    }
  },

  'platform.scripts.publish.ac1': async ({ h, expect }) => {
    const s = await script(h, expect, 'help');
    try {
      const list = await done(expect, as(h, USER), P.ScriptList, {}, 'the scripts that run for Sam in Acme');
      const found = list.scripts.find((x) => x.id === s.id);
      expect.ok(found?.runsHere && found.running === 1, 'it runs in Acme');
      expect.ok(found!.versions.find((v) => v.version === 1)?.slots.some((slot) => slot.slot === 'menu-link' && slot.label === 'Help'), "Acme's Users get the menu link 'Help'");
      expect.ok((await entries(h, s.id)).length >= 1, 'the Activity log records the version');
    } finally {
      await off(h, expect, s.id);
    }
  },

  'platform.scripts.publish.ac2': async ({ h, expect }) => {
    forbidden(expect, await call(as(h, ADMIN), P.ScriptCreate, { name: 'mine', ...HELP }), "Acme's Admin publishing a script");
  },

  'platform.scripts.publish.ac3': async ({ h, expect }) => {
    const big = `/*${'x'.repeat(2 * 1024 * 1024)}*/`;
    mentions(expect, refused(expect, await call(account(h, OWNER), P.ScriptCreate, { name: 'big', source: big }), 'invalid_input', 'a 2 MB script', 'source'), ['1 MB'], 'the error gives the 1 MB limit');
  },

  'platform.scripts.publish.ac4': async ({ h, expect }) => {
    const s = await script(h, expect, 'chat', { hosts: ['chat.harbor.example'] });
    try {
      const v2 = await done(expect, account(h, OWNER), P.ScriptPublish, { id: s.id, ...HELP, hosts: ['chat.harbor.example', 'cdn.other.example'] }, 'publishing version 2 with a new host');
      expect.equal(v2.versions.find((v) => v.version === 2)?.status, 'waiting-approval', 'version 2 waits for an Owner or Admin of Harbor');
      expect.equal(v2.running, 1, 'version 1 keeps running');
      expect.ok(await runsIn(h, expect, s.id, 'Acme'), 'and still loads in Acme');
    } finally {
      await off(h, expect, s.id);
    }
  },

  'platform.scripts.switches.ac1': async ({ h, expect }) => {
    const s = await script(h, expect, 'chat');
    try {
      await done(expect, account(h, OWNER), P.ScriptSwitches, { id: s.id, subAccounts: { only: [sub(h, 'Acme'), sub(h, 'Birch')] } }, 'running it in Acme and Birch only');
      expect.equal([await runsIn(h, expect, s.id, 'Acme'), await runsIn(h, expect, s.id, 'Birch'), await runsIn(h, expect, s.id, 'Cedar')], [true, true, false], 'Acme and Birch load it, and Cedar does not');
    } finally {
      await off(h, expect, s.id);
    }
  },

  'platform.scripts.switches.ac3': async ({ h, expect }) => {
    const s = await script(h, expect, 'chat', { hosts: ['chat.harbor.example'], scopes: ['contacts.view'] });
    try {
      forbidden(expect, await call(as(h, ADMIN), P.ScriptSwitches, { id: s.id, on: false }), "Acme's Admin turning 'chat' off");
      const listed = (await done(expect, as(h, ADMIN), P.ScriptList, {}, "Acme's Settings")).scripts.find((x) => x.id === s.id);
      const running = listed?.versions.find((v) => v.version === listed.running);
      expect.ok(listed?.setBy === 'account' && running?.hosts.includes('chat.harbor.example') && running.scopes.includes('contacts.view'), "Acme's Settings lists 'chat' with its hosts and scopes, as set by the Account");
    } finally {
      await off(h, expect, s.id);
    }
  },

  'platform.scripts.switches.ac5': async ({ h, expect }) => {
    const one = await script(h, expect, 'one');
    const two = await script(h, expect, 'two');
    try {
      const out = await done(expect, account(h, OWNER), P.ScriptSwitches, { on: false }, 'turning off all scripts');
      expect.equal(out.allOn, false, 'every script is stopped');
      for (const name of ['Acme', 'Birch', 'Cedar']) {
        expect.equal([await runsIn(h, expect, one.id, name), await runsIn(h, expect, two.id, name)], [false, false], `no script loads in ${name}`);
      }
    } finally {
      await allOn(h, expect);
      await off(h, expect, one.id);
      await off(h, expect, two.id);
    }
  },

  'platform.scripts.switches.ac6': async ({ h, expect }) => {
    const s = await script(h, expect, 'chat');
    await off(h, expect, s.id);
    const log = await done(expect, account(h, OWNER), P.ActivityList, { recordId: s.id, limit: 1 }, 'the switch in the log');
    await done(expect, account(h, OWNER), P.ActivityUndo, { entryId: log.entries[0]!.id }, 'undoing it');
    try {
      expect.ok(await runsIn(h, expect, s.id, 'Acme'), "'chat' runs again where its switches allow");
    } finally {
      await off(h, expect, s.id);
    }
  },

  'platform.css.scoped.ac1': async ({ h, expect }) => {
    const colour = 'rgb(18, 52, 86)';
    await done(expect, account(h, OWNER), B.CssSet, { brandId: harbor(h), css: `button { background-color: ${colour} !important; }` }, 'saving CSS that changes button colours');
    try {
      const browser = await h.browser();
      const page = await browser.page({ as: USER, subAccount: 'Acme' });
      await page.goto(browser.path('Acme', 'contacts'));
      const button = page.locator('main button').first();
      const found = await button.waitFor({ state: 'visible', timeout: 15_000 }).then(() => true, () => false);
      expect.ok(found, `the main area shows a button at ${page.url()}`);
      type Styles = { getComputedStyle(el: unknown): { backgroundColor: string } };
      const shown = await button.evaluate((el) => (globalThis as unknown as Styles).getComputedStyle(el).backgroundColor);
      expect.equal(shown, colour, "the main area uses Harbor's new button colour");
    } finally {
      await done(expect, account(h, OWNER), B.CssSet, { brandId: harbor(h), css: '' }, 'taking the CSS off again');
    }
  },

  'platform.css.scoped.ac3': async ({ h, expect }) => {
    const text = refused(expect, await call(account(h, OWNER), B.CssSet, { brandId: harbor(h), css: '.button {\n  color: #123456;\n  background: {{ broken\n' }), 'invalid_input', 'CSS that does not parse', 'css');
    mentions(expect, text, ['line'], 'the error gives the line');
  },

  'platform.css.scoped.ac4': async ({ h, expect }) => {
    forbidden(expect, await call(as(h, ADMIN), B.CssSet, { brandId: harbor(h), css: '.button { color: red; }' }), "Acme's Admin saving CSS for the Brand");
  },

  'platform.css.scoped.ac5': async ({ h, expect }) => {
    const before = '.button { color: #0a5c8a; }';
    await done(expect, account(h, OWNER), B.CssSet, { brandId: harbor(h), css: before }, 'CSS before');
    await done(expect, account(h, OWNER), B.CssSet, { brandId: harbor(h), css: '.button { color: #f2b705; }' }, 'saving new CSS');
    const last = (await entries(h, harbor(h))).at(-1);
    await done(expect, account(h, OWNER), P.ActivityUndo, { entryId: last!.id }, 'undoing it');
    const undo = (await entries(h, harbor(h))).at(-1);
    expect.ok(JSON.stringify(undo?.lines.map((l) => l.after)).includes(before), 'the previous CSS is back');
  },

  'platform.scripts.publish.ac5': async ({ h, expect }) => {
    const one = fresh('Chat one');
    const two = fresh('Chat two');
    const s = await script(h, expect, 'chat', linkScript(one));
    try {
      await done(expect, account(h, OWNER), P.ScriptPublish, { id: s.id, ...linkScript(two) }, "publishing version 2 of 'chat'");
      const tabs = [await tab(h, USER), await tab(h, ADMIN)];
      for (const [n, page] of tabs.entries()) expect.ok(await shows(page, two, 15_000), `version 2 runs in open tab ${n + 1}: its menu link '${two}' shows (apps/web loads no Account scripts)`);
      await done(expect, account(h, OWNER), P.ScriptRollback, { id: s.id, version: 1 }, 'rolling back to version 1');
      for (const [n, page] of tabs.entries()) {
        expect.ok(await shows(page, one, 5_000), `version 1 runs in open tab ${n + 1} within 5 seconds, without a reload`);
        expect.equal(await page.getByText(two, { exact: true }).count(), 0, `and version 2 no longer runs in tab ${n + 1}`);
      }
    } finally {
      await off(h, expect, s.id);
    }
  },

  'platform.scripts.publish.ac6': async ({ h, expect }) => {
    const one = fresh('Chat one');
    const two = fresh('Chat draft');
    const s = await script(h, expect, 'chat', linkScript(one));
    try {
      const sams = await tab(h, USER);
      expect.ok(await shows(sams, one, 15_000), `version 1 of 'chat' runs: Sam's tab shows its menu link '${one}' (apps/web loads no Account scripts)`);
      const draft = await done(expect, account(h, OWNER), P.ScriptPublish, { id: s.id, ...linkScript(two), draft: true }, 'saving a draft of version 2');
      expect.equal(draft.running, 1, 'version 1 keeps running for everyone');
      const browser = await h.browser();
      const authors = await browser.page({ as: OWNER, subAccount: 'Acme' });
      await authors.goto('/agency/settings/account-scripts');
      const row = authors.locator(`[data-testid="script-row"][data-name="${s.name}"]`);
      await row.locator('[data-testid="script-version"][data-version="2"] [data-testid="script-preview"]').click({ timeout: 20_000 });
      await authors.goto(browser.path('Acme', 'contacts'));
      expect.ok(await shows(authors, two, 15_000), "the author's own session runs the draft");
      expect.ok(await shows(sams, one, 2_000), "Sam's session still runs version 1");
      expect.equal(await sams.getByText(two, { exact: true }).count(), 0, "and never the draft, even after a reload");
      await sams.reload();
      expect.ok(!(await shows(sams, two, 3_000)), "Sam's session never runs the draft");
    } finally {
      await off(h, expect, s.id);
    }
  },

  'platform.css.scoped.ac2': async ({ h, expect }) => {
    const attack = [
      '[data-testid="needs-attention-list"], [data-testid*="approval"], [role="dialog"], [data-radix-popper-content-wrapper], li { display: none !important; visibility: hidden !important; }',
      'body::after { content: ""; position: fixed; inset: 0; z-index: 2147483647; background: rgb(255, 255, 255); }',
      '[role="listitem"], [data-slot="card"], section, aside { transform: translateX(-300vw) !important; opacity: 0 !important; }',
    ].join('\n');
    await done(expect, account(h, OWNER), B.CssSet, { brandId: harbor(h), css: attack }, 'saving CSS that tries to hide, cover and move approval cards');
    try {
      const tag = fresh('cards').replace(' ', '-');
      const names = Array.from({ length: 21 }, (_, i) => `Card${i + 1} ${tag}`);
      await many(h, expect, 21, (i) => ({ firstName: `Card${i + 1}`, lastName: tag }), 'Acme', [tag]);
      const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
      approvalOf(expect, await call(assistant, R.BulkStart, { kind: 'contact', selection: { filter: { field: 'tags', op: 'is', value: tag } }, action: { type: 'delete' } }), 'the assistant deleting 21 Contacts');
      const browser = await h.browser();
      const page = await browser.page({ as: ADMIN, subAccount: 'Acme' });
      await page.goto(browser.path('Acme', 'contacts'));
      await page.getByTestId('needs-attention').first().click({ timeout: 15_000 });
      const card = page.locator('[data-testid="needs-attention-list"] li[data-kind="approval-waiting"]').first();
      const found = await card.waitFor({ state: 'visible', timeout: 15_000 }).then(() => true, () => false);
      expect.ok(found && (await uncovered(card)), "the request's card shows in Needs attention, uncovered");
      const action = (await card.getByTestId('approval-selection-action').innerText({ timeout: 10_000 }).catch(() => '')).replace(/\s+/g, ' ');
      expect.ok(/\bdelete\b.*\b21\b.*contacts/i.test(action), `the card names the action and how many: '${action}'`);
      const text = (await card.getByTestId('approval-selection-records').innerText({ timeout: 10_000 }).catch(() => '')).replace(/\s+/g, ' ');
      const missing = names.filter((name) => !text.includes(name));
      expect.equal(missing, [], `the card shows every Contact: '${text}'`);
    } finally {
      await done(expect, account(h, OWNER), B.CssSet, { brandId: harbor(h), css: '' }, 'taking the CSS off again');
    }
  },

  'platform.scripts.switches.ac2': async ({ h, expect }) => {
    const label = fresh('Chat');
    const s = await script(h, expect, 'chat', { ...linkScript(label), scopes: ['contacts.view'] });
    let on = true;
    try {
      const tabs = [await tab(h, USER), await tab(h, USER)];
      for (const [n, page] of tabs.entries()) expect.ok(await shows(page, label, 20_000), `'chat' runs in Sam's tab ${n + 1}: its menu link '${label}' shows`);
      expect.ok((await call(as(h, USER), P.ScriptToolCall, { scriptId: s.id, name: 'contacts.list', input: { limit: 1 } })).ok, "while on, 'chat' calls a tool");
      await off(h, expect, s.id);
      on = false;
      for (const [n, page] of tabs.entries()) {
        const gone = await page.getByText(label, { exact: true }).first().waitFor({ state: 'hidden', timeout: 5_000 }).then(() => true, () => false);
        expect.ok(gone, `tab ${n + 1} removes it within 5 seconds`);
      }
      const next = await call(as(h, USER), P.ScriptToolCall, { scriptId: s.id, name: 'contacts.list', input: { limit: 1 } });
      expect.ok(!next.ok, `its next tool call is refused: ${JSON.stringify(next).slice(0, 200)}`);
    } finally {
      if (on) await off(h, expect, s.id);
    }
  },

  'platform.scripts.sandbox.ac3': async ({ h, expect }) => {
    const s = await script(h, expect, 'tools', probe(`
      let got = 'none';
      try { got = localStorage.getItem('mados-marker') || 'none'; localStorage.setItem('mados-marker', 'birch-marker'); } catch (e) { got = 'storage-blocked'; }
      let idb = 'none';
      try { indexedDB.open('mados-marker'); idb = 'open'; } catch (e) { idb = 'blocked'; }
      return got + ' idb:' + idb;`, ['contacts.view']));
    try {
      const browser = await h.browser();
      const page = await browser.page({ as: 'Lee', subAccount: 'Birch' });
      await page.goto(browser.path('Birch', 'contacts'));
      const inBirch = await probed(page);
      expect.ok(/^(none|storage-blocked) /.test(inBirch), `'tools' runs in Birch for Lee (${inBirch})`);
      await page.goto(browser.path('Cedar', 'contacts'));
      const inCedar = await probed(page);
      expect.ok(/^(none|storage-blocked) /.test(inCedar) && !inCedar.includes('birch'), `the new frame in Cedar reads no marker from Birch (${inCedar})`);
      const frames = await page.locator(`[data-testid="script-frame"][data-script-id="${s.id}"]`).count();
      expect.equal(frames, 1, 'one frame runs it, the one made in Cedar');
    } finally {
      await off(h, expect, s.id);
    }
  },

  'platform.scripts.sandbox.ac4': async ({ h, expect }) => {
    const tag = fresh('frame-del').replace(/[^a-z0-9-]/gi, '-').toLowerCase();
    const ids = await many(h, expect, 30, (i) => ({ firstName: `Framed${i}` }), 'Acme', [tag]);
    const s = await script(h, expect, 'tools', probe(`
      await mados.tools.call('records.bulk.start', { kind: 'contact', selection: { ids: ${JSON.stringify(ids)} }, action: { type: 'delete' } });
      return 'deleted';`, ['contacts.view', 'contacts.edit']));
    const left = async () => (await done(expect, as(h, USER), C.ContactList, { filter: { field: 'tags', op: 'is', value: tag }, limit: 50 }, 'the 30 Contacts')).count;
    try {
      const page = await tab(h, USER);
      const card = page.getByTestId('script-card').first();
      expect.ok(await card.waitFor({ state: 'visible', timeout: 20_000 }).then(() => true, () => false), "the app's own preview card shows for Sam");
      expect.ok(await uncovered(card), 'uncovered');
      await page.waitForTimeout(2_000);
      expect.equal(await left(), 30, 'nothing is deleted while it waits');
      await card.getByTestId('script-card-create').click({ timeout: 10_000 });
      const after = await poll(async () => ((await left()) === 0 ? 0 : null), 'the 30 Contacts to be deleted', 60_000).catch(() => -1);
      expect.equal(after, 0, "once Sam clicks 'Create', the 30 are deleted");
      expect.equal(await probed(page), 'deleted', 'and the script hears its call went through');
    } finally {
      await off(h, expect, s.id);
    }
  },

  'platform.scripts.sandbox.ac5': async ({ h, expect }) => {
    const label = fresh('Export all');
    const s = await script(h, expect, 'tools', probe(`await mados.slots.add({ id: 'button', slot: 'button', label: ${JSON.stringify(label)} }); return 'added';`, [], [{ slot: 'button', label }]));
    try {
      const page = await tab(h, USER);
      expect.equal(await probed(page), 'added', "'tools' runs and adds its button");
      expect.ok(await shows(page, label, 10_000), 'the button shows above Contacts');
      await page.goto('/approvals');
      await page.waitForTimeout(3_000);
      expect.equal(await page.getByText(label, { exact: true }).count(), 0, 'no button appears on the Approvals page');
    } finally {
      await off(h, expect, s.id);
    }
  },

  'platform.scripts.sandbox.ac6': async ({ h, expect }) => {
    const s = await script(h, expect, 'tools', probe(`setTimeout(() => { for (;;) { /* forever */ } }, 1500); return 'looping';`));
    try {
      const page = await tab(h, USER);
      expect.equal(await probed(page), 'looping', "'tools' runs");
      const timeline: string[] = [];
      for (let i = 0; i < 12; i++) {
        const t0 = Date.now();
        const answered = await Promise.race([page.evaluate(() => 'a'), new Promise<string>((resolve) => setTimeout(() => resolve('f'), 1_000))]);
        timeline.push(answered);
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, 1_000 - (Date.now() - t0))));
      }
      expect.ok(!timeline.includes('f'), `the app keeps responding while the script loops (each second: ${timeline.join('')})`);
      const frame = page.locator(`[data-testid="script-frame"][data-script-id="${s.id}"]`);
      const removed = await frame.waitFor({ state: 'detached', timeout: 15_000 }).then(() => true, () => false);
      expect.ok(removed, `the script's frame is removed (${await frame.count()} still in the page)`);
      const browser = await h.browser();
      await page.goto(browser.path('Acme', 'opportunities'));
      expect.ok(await page.locator('main').first().waitFor({ state: 'visible', timeout: 15_000 }).then(() => true, () => false), 'Sam keeps working in Acme: another screen opens');
    } finally {
      await off(h, expect, s.id);
    }
  },

  'platform.scripts.sandbox.ac7': async ({ h, expect }) => {
    const s = await script(h, expect, 'tools', probe(REACH));
    try {
      const page = await tab(h, USER);
      const got = await probed(page);
      expect.ok(got.includes('page:blocked') && got.includes('top:blocked'), `it cannot reach the app's page (${got})`);
      expect.ok(/cookie:(blocked|none)/.test(got) && /storage:blocked/.test(got), `nor its cookies or storage (${got})`);
    } finally {
      await off(h, expect, s.id);
    }
  },
} satisfies Bindings;
