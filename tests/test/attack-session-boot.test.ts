// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AnyTool } from '@mados/tools';
import type { Driver, Outcome } from '../src/index.ts';
import { BAY, bootWithBay, driverFor, type AccessHarness } from './access/support.ts';

let h: AccessHarness;
beforeAll(async () => {
  h = await bootWithBay();
}, 10 * 60_000);
afterAll(async () => {
  await h?.drop();
});

const OWNER = 'Owner of Harbor';
const ADMIN = 'Admin of Harbor';
const HARBOR_DIGITAL = 'Harbor Digital';
const SEED = Number(process.env['E2E_SEED'] ?? Math.floor(Math.random() * 2 ** 31));
const ACTIONS = ['view', 'create', 'edit', 'delete', 'export', 'send', 'publish', 'refund', 'manage-settings'] as const;
const ADMINISTRATION = ['roles', 'users', 'keys', 'apps', 'operator-access', 'billing'];

function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = random(SEED);
const pick = <T>(list: readonly T[], n: number): T[] => {
  const copy = [...list];
  const out: T[] = [];
  while (out.length < n && copy.length > 0) out.push(...copy.splice(Math.floor(rand() * copy.length), 1));
  return out;
};

interface Part {
  ok: boolean;
  data?: unknown;
  code?: string;
  message?: string;
}
interface MenuItem {
  key: string;
  label: string;
  hidden: boolean;
  link?: unknown;
}
interface MenuOut {
  brandId: string;
  clientPlanId: string | null;
  items: MenuItem[];
}
interface SessionOut {
  account: { id: string };
  brand: { id: string } | null;
  subAccounts: { id: string; name: string; roleName: string }[];
  may?: string[];
}
interface BootOut {
  session: SessionOut;
  theme: Part;
  menu: Part | null;
  may: string[];
}

type RoleModel = { kind: 'owner' | 'admin' | 'user' } | { kind: 'custom'; rights: Record<string, string[]> };

function seesModule(role: RoleModel, module: string): boolean {
  if (role.kind === 'custom') return role.rights[module]?.includes('view') ?? false;
  return role.kind === 'user' ? !ADMINISTRATION.includes(module) : true;
}

const code = (o: Outcome): string => (o.ok ? 'ok' : o.error.code);
const said = (o: Outcome): string => (o.ok ? `ok ${JSON.stringify(o.data).slice(0, 300)}` : `${o.error.code}: ${o.error.message}`);
const partOf = (o: Outcome): Part => (o.ok ? { ok: true, data: o.data } : { ok: false, code: o.error.code, message: o.error.message });
const sorted = (list: readonly string[]): string[] => [...list].sort();
const without = <T extends object>(o: T, key: string): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));
const sub = (name: string): string => h.world.subAccount(name).id;
const rest = (who: string, place: string | null, brand?: string): Driver => h.as(who, { subAccount: place, ...(brand === undefined ? {} : { brand }) }).driver('rest');
function ok<T>(o: Outcome, what: string): T {
  if (!o.ok) throw new Error(`${what}: ${said(o)}`);
  return o.data as T;
}

let catalogue: string[] = [];
let plainReads: AnyTool[] = [];
const chunks = (list: readonly string[], size = 200): string[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

beforeAll(() => {
  catalogue = sorted(h.registry.tools.map((t) => t.name));
  plainReads = h.registry.tools.filter(
    (t) => t.actionClass === 'read' && !t.spends && !t.sensitive && t.principals.includes('user') && !/export|download|sign-in|token|link/.test(t.name) && t.input.safeParse({}).success,
  );
});

interface Case {
  label: string;
  who: string;
  place: string | null;
  brand?: string;
  role: RoleModel;
  reaches: readonly string[];
  look: string;
  off?: readonly string[];
}

const ownerViews = new Map<string, { may: Set<string>; menu: MenuOut | null }>();
async function ownerView(account: string, place: string | null, brand?: string): Promise<{ may: Set<string>; menu: MenuOut | null }> {
  const owner = account === 'Harbor' ? OWNER : `Owner of ${account}`;
  const key = `${owner}|${place ?? ''}|${brand ?? ''}`;
  const known = ownerViews.get(key);
  if (known) return known;
  const d = rest(owner, place, brand);
  const may = new Set<string>();
  for (const tools of chunks(catalogue)) for (const t of ok<SessionOut>(await d.call('session.get', { tools }), `the Owner's session.get in ${place ?? 'Account scope'}`).may ?? []) may.add(t);
  const menu = place === null ? null : ok<MenuOut>(await d.call('brands.menu.get', {}), `the Owner's menu in ${place}`);
  const view = { may, menu };
  ownerViews.set(key, view);
  return view;
}
const forget = () => {
  ownerViews.clear();
  ownerAnswers.clear();
};

function foreignIds(c: Case, accountId: string, allowedBrands: ReadonlySet<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const a of h.world.accounts) if (a.id !== accountId) out.set(a.id, `Account ${a.name}`);
  for (const b of h.world.brands) if (!allowedBrands.has(b.id)) out.set(b.id, `Brand ${b.name}`);
  for (const s of h.world.subAccounts) if (!c.reaches.includes(s.name) && s.name !== c.place) out.set(s.id, `Sub-account ${s.name}`);
  const me = h.world.user(c.who).id;
  for (const u of h.world.users) if (u.id !== me) out.set(u.id, `User ${u.name}`);
  return out;
}

async function holds(c: Case): Promise<BootOut | null> {
  const what = `${c.label} (seed ${SEED})`;
  const d = rest(c.who, c.place, c.brand);
  const asked = await Promise.all(chunks(catalogue).map(async (tools) => ({ tools, boot: await d.call('session.boot', { tools }), get: await d.call('session.get', { tools }) })));
  const first = asked[0];
  if (!first) throw new Error('no tools in the catalogue');
  if (!first.get.ok) {
    for (const a of asked) expect(code(a.boot), `${what}: session.get refuses (${said(a.get)}), so session.boot refuses the same: ${said(a.boot)}`).toBe(code(a.get));
    return null;
  }
  const may = new Set<string>();
  let boot: BootOut | undefined;
  for (const a of asked) {
    const b = ok<BootOut>(a.boot, `${what}: session.boot`);
    const g = ok<SessionOut>(a.get, `${what}: session.get`);
    expect(b.session, `${what}: the boot's session is session.get's answer but its may`).toEqual(without(g, 'may'));
    expect(sorted(b.may), `${what}: may over ${a.tools[0]}..${a.tools.at(-1)} equals session.get's`).toEqual(sorted(g.may ?? []));
    for (const t of b.may) may.add(t);
    boot = b;
  }
  if (!boot) throw new Error('no boot answer');

  const theme = await d.call('brands.theme.get', {});
  expect(boot.theme, `${what}: the look is brands.theme.get's answer`).toEqual(partOf(theme));
  if (c.place === null) expect(boot.menu, `${what}: no menu at Account scope`).toBeNull();
  else expect(boot.menu, `${what}: the menu is brands.menu.get's answer`).toEqual(partOf(await d.call('brands.menu.get', {})));

  expect(sorted(boot.session.subAccounts.map((s) => s.name)), `${what}: the Sub-accounts listed`).toEqual(sorted(c.reaches));
  const look = h.world.brand(c.look).id;
  if (boot.theme.ok) expect((boot.theme.data as { brandId?: string }).brandId, `${what}: the look is ${c.look}'s`).toBe(look);
  if (boot.menu?.ok) expect((boot.menu.data as MenuOut).brandId, `${what}: the menu is ${c.look}'s`).toBe(look);
  const allowed = new Set([look, ...(boot.session.brand ? [boot.session.brand.id] : [])]);
  const text = JSON.stringify(boot);
  const leaked = [...foreignIds(c, boot.session.account.id, allowed)].filter(([id]) => text.includes(id)).map(([, name]) => name);
  expect(leaked, `${what}: ids the boot read must not name`).toEqual([]);

  const account = h.world.accounts.find((a) => a.id === boot?.session.account.id)?.name ?? '';
  const owner = await ownerView(account, c.place, c.brand);
  if (c.place !== null && boot.menu?.ok && owner.menu) {
    const shown = (boot.menu.data as MenuOut).items.map((i) => i.key);
    const expected = owner.menu.items.filter((i) => i.link !== undefined || i.key === 'dashboard' || seesModule(c.role, i.key)).map((i) => i.key);
    expect(shown, `${what}: the menu's items for the Role ${JSON.stringify(c.role)}`).toEqual(expected);
  }

  for (const module of c.off ?? []) {
    if (boot.menu?.ok) expect((boot.menu.data as MenuOut).items.map((i) => i.key), `${what}: ${module} is off`).not.toContain(module);
    for (const tool of SHELL_READS.filter((t) => h.registry.get(t)?.permission.module === module)) {
      expect(may.has(tool), `${what}: ${tool} in may with ${module} off`).toBe(false);
      const out = await d.call(tool, {});
      expect(code(out), `${what}: ${tool} with ${module} off: ${said(out)}`).not.toBe('ok');
    }
  }

  const offered = plainReads.filter((t) => owner.may.has(t.name));
  for (const t of await answeredForOwner(account, c, offered.filter((t) => !may.has(t.name)), 10)) {
    const out = await d.call(t.name, {});
    expect(code(out), `${what}: ${t.name} is not in may, so calling it is refused: ${said(out)}`).not.toBe('ok');
  }
  for (const t of await answeredForOwner(account, c, offered.filter((t) => SHELL_READS.includes(t.name)), SHELL_READS.length)) {
    const out = await d.call(t.name, {});
    expect({ tool: t.name, may: may.has(t.name), letThrough: code(out) !== 'forbidden' && code(out) !== 'not_found' }, `${what}: ${said(out)}`).toEqual({ tool: t.name, may: may.has(t.name), letThrough: may.has(t.name) });
  }
  return boot;
}

const SHELL_READS: readonly string[] = [
  'conversations.list',
  'calendars.list',
  'tasks.list',
  'contacts.list',
  'companies.list',
  'opportunities.list',
  'campaigns.list',
  'sites.projects.list',
  'memberships.courses.list',
  'reviews.list',
  'workflows.list',
  'live-ai-agents.list',
  'payments.invoices.list',
  'dashboards.list',
  'wallet.get',
  'calls.list',
];

const ownerAnswers = new Map<string, string>();
async function answeredForOwner(account: string, c: Case, tools: readonly AnyTool[], n: number): Promise<AnyTool[]> {
  const owner = account === 'Harbor' ? OWNER : `Owner of ${account}`;
  const d = rest(owner, c.place, c.brand);
  const out: AnyTool[] = [];
  for (const t of pick(tools, tools.length)) {
    if (out.length >= n) break;
    const key = `${owner}|${c.place ?? ''}|${c.brand ?? ''}|${t.name}`;
    let answer = ownerAnswers.get(key);
    if (answer === undefined) {
      answer = code(await d.call(t.name, {}));
      ownerAnswers.set(key, answer);
    }
    if (answer === 'ok') out.push(t);
  }
  return out;
}

const HARBOR_STAFF_REACH = ['Acme', 'Birch', 'Cedar'];

describe('session.boot for the built-in Roles, the agency viewing its clients and each Account', () => {
  const cases: Case[] = [
    { label: "Harbor's Owner at Account scope", who: OWNER, place: null, role: { kind: 'owner' }, reaches: HARBOR_STAFF_REACH, look: HARBOR_DIGITAL },
    { label: "Harbor's Owner at Account scope on Bay's host", who: OWNER, place: null, brand: BAY.name, role: { kind: 'owner' }, reaches: HARBOR_STAFF_REACH, look: BAY.name },
    { label: "Harbor's Owner viewing the client Acme", who: OWNER, place: 'Acme', role: { kind: 'owner' }, reaches: HARBOR_STAFF_REACH, look: HARBOR_DIGITAL },
    { label: "Harbor's Owner viewing the client Birch, which Bay serves", who: OWNER, place: 'Birch', role: { kind: 'owner' }, reaches: HARBOR_STAFF_REACH, look: BAY.name },
    { label: "Harbor's Admin at Account scope", who: ADMIN, place: null, role: { kind: 'admin' }, reaches: HARBOR_STAFF_REACH, look: HARBOR_DIGITAL },
    { label: "Harbor's Admin viewing Cedar", who: ADMIN, place: 'Cedar', role: { kind: 'admin' }, reaches: HARBOR_STAFF_REACH, look: HARBOR_DIGITAL },
    { label: 'Sam (User) in Acme', who: 'Sam', place: 'Acme', role: { kind: 'user' }, reaches: ['Acme'], look: HARBOR_DIGITAL },
    { label: 'Sam (User) at Account scope', who: 'Sam', place: null, role: { kind: 'user' }, reaches: ['Acme'], look: HARBOR_DIGITAL },
    { label: 'Lee (User) in Birch on Bay', who: 'Lee', place: 'Birch', role: { kind: 'user' }, reaches: ['Birch', 'Cedar'], look: BAY.name },
    { label: "Acme's own Owner in Acme", who: 'Acme Owner', place: 'Acme', role: { kind: 'owner' }, reaches: ['Acme'], look: HARBOR_DIGITAL },
    { label: "Acme's own Admin in Acme", who: 'Acme Admin', place: 'Acme', role: { kind: 'admin' }, reaches: ['Acme'], look: HARBOR_DIGITAL },
    { label: "Acme's own User in Acme", who: 'Acme User', place: 'Acme', role: { kind: 'user' }, reaches: ['Acme'], look: HARBOR_DIGITAL },
    { label: "Acme's own User at Account scope (Sub-account-only staff)", who: 'Acme User', place: null, role: { kind: 'user' }, reaches: ['Acme'], look: HARBOR_DIGITAL },
    { label: "Birch's own Admin in Birch on Bay", who: 'Birch Admin', place: 'Birch', role: { kind: 'admin' }, reaches: ['Birch'], look: BAY.name },
    { label: "Juniper's Owner in its one business", who: 'Owner of Juniper', place: 'Juniper', role: { kind: 'owner' }, reaches: ['Juniper'], look: 'Juniper' },
    { label: "Juniper's Owner at Account scope", who: 'Owner of Juniper', place: null, role: { kind: 'owner' }, reaches: ['Juniper'], look: 'Juniper' },
    { label: "Kestrel's Owner in Kestrel", who: 'Owner of Kestrel', place: 'Kestrel', role: { kind: 'owner' }, reaches: ['Kestrel'], look: 'Kestrel' },
  ];
  for (const c of cases) {
    it(`${c.label}: every part equals its own read, the menu follows the Role, may follows the server, nothing of anyone else`, async () => {
      expect(await holds(c), `${c.label} is let in`).not.toBeNull();
    }, 180_000);
  }
});

function randomRights(modules: readonly string[]): { rights: Record<string, string[]>; onlyAssigned: boolean; hiddenFields: string[] } {
  const rights: Record<string, string[]> = {};
  for (const module of modules) {
    if (rand() < 0.4) continue;
    const actions = ACTIONS.filter((a) => (a === 'view' ? rand() < 0.55 : rand() < 0.3));
    if (actions.length > 0) rights[module] = actions;
  }
  const [seen, blind] = pick(modules, 2);
  if (seen !== undefined) rights[seen] = [...new Set(['view', ...(rights[seen] ?? [])])];
  if (blind !== undefined) rights[blind] = ['create', 'edit', 'manage-settings'];
  return { rights, onlyAssigned: rand() < 0.3, hiddenFields: rand() < 0.3 ? ['source'] : [] };
}

describe('brands.menu.get alone, held to the Role as made (no session.boot)', () => {
  it('for ten random Roles each of Kim (an Account Role) in Acme and Cedar\'s own User (a Sub-account Role) in Cedar, the menu shows a module exactly where the Role has its view right', async () => {
    const acme = await ownerView('Harbor', 'Acme');
    const cedar = await ownerView('Harbor', 'Cedar');
    const modules = [...new Set([...(acme.menu?.items ?? []).filter((i) => i.link === undefined && i.key !== 'dashboard').map((i) => i.key), 'notes', 'brands', 'settings'])];
    const kimsRole = ok<{ id: string }>(await rest(OWNER, null).call('roles.create', { name: `Menu check Kim ${SEED}`, rights: { contacts: ['view'] } }), "Kim's Role");
    const cedarsRole = ok<{ id: string }>(await rest(OWNER, 'Cedar').call('roles.create', { name: `Menu check Cedar ${SEED}`, rights: { contacts: ['view'] } }), "Cedar's Role");
    ok(await rest(OWNER, null).call('users.role.set', { userId: h.world.user('Kim').id, role: { roleId: kimsRole.id } }), 'Kim on it');
    ok(await rest(OWNER, 'Cedar').call('users.role.set', { userId: h.world.user('Cedar User').id, role: { roleId: cedarsRole.id } }), "Cedar's User on Cedar's");
    try {
      for (let i = 0; i < 10; i++) {
        for (const [who, place, at, role, owner] of [
          ['Kim', 'Acme', null, kimsRole.id, acme],
          ['Cedar User', 'Cedar', 'Cedar', cedarsRole.id, cedar],
        ] as const) {
          const r = randomRights(modules);
          ok(await rest(OWNER, at).call('roles.update', { id: role, rights: r.rights }), `changing ${who}'s Role (seed ${SEED})`);
          const menu = ok<MenuOut>(await rest(who, place).call('brands.menu.get', {}), `${who}'s menu`);
          const expected = (owner.menu?.items ?? []).filter((it) => it.link !== undefined || it.key === 'dashboard' || seesModule({ kind: 'custom', rights: r.rights }, it.key)).map((it) => it.key);
          expect(menu.items.map((it) => it.key), `${who} in ${place}, rights ${JSON.stringify(r.rights)} (seed ${SEED})`).toEqual(expected);
        }
      }
    } finally {
      await rest(OWNER, null).call('users.role.set', { userId: h.world.user('Kim').id, role: { builtIn: 'user' } });
      await rest(OWNER, 'Cedar').call('users.role.set', { userId: h.world.user('Cedar User').id, role: { builtIn: 'user' } });
    }
  }, 300_000);
});

describe('session.boot for custom Roles of random mixes, at Account level and as a Sub-account\'s own, with modules switched off', () => {
  const ROUNDS = 5;
  let modules: string[] = [];
  const made: Record<string, { id: string; at: string | null }> = {};
  let setup: string | null = 'not run';

  beforeAll(async () => {
    try {
      await makeRoles();
      setup = null;
    } catch (error) {
      setup = String(error);
    }
  }, 180_000);

  async function makeRoles(): Promise<void> {
    const acme = await ownerView('Harbor', 'Acme');
    modules = [...new Set([...(acme.menu?.items ?? []).filter((i) => i.link === undefined && i.key !== 'dashboard').map((i) => i.key), 'notes', 'brands', 'settings', 'users', 'roles', 'clients'])];
    for (const [key, at] of [
      ['kim', null],
      ['lee', null],
      ['acme', 'Acme'],
      ['cedar-admin', 'Cedar'],
      ['cedar-user', 'Cedar'],
    ] as const) {
      const role = ok<{ id: string }>(await rest(OWNER, at).call('roles.create', { name: `Front desk ${key} ${SEED}`, rights: { contacts: ['view'] } }), `making the Role ${key}`);
      made[key] = { id: role.id, at };
    }
    const assign = async (who: string, key: string) => {
      const role = made[key];
      if (!role) throw new Error(`no Role ${key}`);
      ok(await rest(OWNER, role.at).call('users.role.set', { userId: h.world.user(who).id, role: { roleId: role.id } }), `giving ${who} the Role ${key}`);
    };
    await assign('Kim', 'kim');
    await assign('Acme User', 'acme');
    await assign('Lee', 'lee');
    await assign('Cedar Admin', 'cedar-admin');
    await assign('Cedar User', 'cedar-user');
  }

  afterAll(async () => {
    for (const [who, at, builtIn] of [
      ['Kim', null, 'user'],
      ['Acme User', 'Acme', 'user'],
      ['Lee', null, 'user'],
      ['Cedar Admin', 'Cedar', 'admin'],
      ['Cedar User', 'Cedar', 'user'],
    ] as const) {
      await rest(OWNER, at).call('users.role.set', { userId: h.world.user(who).id, role: { builtIn } });
    }
    forget();
  });

  for (let round = 1; round <= ROUNDS; round++) {
    it(`round ${round}: new random Roles for Kim and Lee (Account Roles), and Acme's User and Cedar's own Admin and User (Sub-account Roles)${round % 2 === 0 ? ', with modules switched off in Acme' : ''}`, async () => {
      expect(setup, 'the Roles were made and given').toBeNull();
      const roles: Record<string, ReturnType<typeof randomRights>> = {};
      for (const [key, role] of Object.entries(made)) {
        const r = randomRights(modules);
        roles[key] = r;
        ok(await rest(OWNER, role.at).call('roles.update', { id: role.id, rights: r.rights, onlyAssigned: r.onlyAssigned, hiddenFields: r.hiddenFields }), `changing the Role ${key} (seed ${SEED})`);
      }
      const off = round % 2 === 0 ? pick(modules.filter((m) => !['notes', 'brands', 'settings', 'users', 'roles', 'clients'].includes(m)), 2) : [];
      const switches = Object.fromEntries(off.map((m) => [m, false]));
      if (off.length > 0) ok(await rest(OWNER, null).call('clients.features.set', { target: { subAccountId: sub('Acme') }, features: switches }), `switching ${off.join(', ')} off in Acme`);
      forget();
      const custom = (key: string): RoleModel => ({ kind: 'custom', rights: roles[key]?.rights ?? {} });
      try {
        const cases: Case[] = [
          { label: `Kim on an Account Role in Acme${off.length ? ` (${off.join(', ')} off)` : ''}`, who: 'Kim', place: 'Acme', role: custom('kim'), reaches: ['Acme'], look: HARBOR_DIGITAL, off },
          { label: 'Kim on an Account Role at Account scope', who: 'Kim', place: null, role: custom('kim'), reaches: ['Acme'], look: HARBOR_DIGITAL },
          { label: "Acme's User on Acme's own Role in Acme", who: 'Acme User', place: 'Acme', role: custom('acme'), reaches: ['Acme'], look: HARBOR_DIGITAL },
          { label: "Acme's User on Acme's own Role at Account scope", who: 'Acme User', place: null, role: custom('acme'), reaches: ['Acme'], look: HARBOR_DIGITAL },
          { label: 'Lee on an Account Role in Birch on Bay', who: 'Lee', place: 'Birch', role: custom('lee'), reaches: ['Birch', 'Cedar'], look: BAY.name },
          { label: 'Lee on an Account Role in Cedar', who: 'Lee', place: 'Cedar', role: custom('lee'), reaches: ['Birch', 'Cedar'], look: HARBOR_DIGITAL },
          { label: 'Lee at Account scope on Bay', who: 'Lee', place: null, brand: BAY.name, role: custom('lee'), reaches: ['Birch', 'Cedar'], look: BAY.name },
          { label: "Cedar's own Admin on a narrower Cedar Role in Cedar", who: 'Cedar Admin', place: 'Cedar', role: custom('cedar-admin'), reaches: ['Cedar'], look: HARBOR_DIGITAL },
          { label: "Cedar's own User on Cedar's own Role in Cedar", who: 'Cedar User', place: 'Cedar', role: custom('cedar-user'), reaches: ['Cedar'], look: HARBOR_DIGITAL },
          { label: "Cedar's own User on Cedar's own Role at Account scope", who: 'Cedar User', place: null, role: custom('cedar-user'), reaches: ['Cedar'], look: HARBOR_DIGITAL },
          { label: "Harbor's Admin still Admin in Cedar", who: ADMIN, place: 'Cedar', role: { kind: 'admin' }, reaches: HARBOR_STAFF_REACH, look: HARBOR_DIGITAL },
          { label: `Harbor's Admin still Admin in Acme${off.length ? ` (${off.join(', ')} off)` : ''}`, who: ADMIN, place: 'Acme', role: { kind: 'admin' }, reaches: HARBOR_STAFF_REACH, look: HARBOR_DIGITAL, off },
          { label: `Sam (User) in Acme${off.length ? ` (${off.join(', ')} off)` : ''}`, who: 'Sam', place: 'Acme', role: { kind: 'user' }, reaches: ['Acme'], look: HARBOR_DIGITAL, off },
        ];
        for (const c of cases) expect(await holds(c), `${c.label} is let in (seed ${SEED})`).not.toBeNull();
      } finally {
        if (off.length > 0) await rest(OWNER, null).call('clients.features.set', { target: { subAccountId: sub('Acme') }, features: Object.fromEntries(off.map((m) => [m, true])) });
      }
    }, 600_000);
  }
});

describe('places and principals the separate reads refuse', () => {
  it('a Sub-account the User does not reach, and another Account\'s Sub-account named with a Harbor session, refuse session.boot as they refuse session.get', async () => {
    for (const [who, place] of [
      ['Sam', 'Birch'],
      ['Acme User', 'Cedar'],
      ['Lee', 'Acme'],
    ] as const) {
      expect(await holds({ label: `${who} in ${place}, not reached`, who, place, role: { kind: 'user' }, reaches: [], look: HARBOR_DIGITAL }), `${who} in ${place}`).toBeNull();
    }
    const host = h.world.brand(HARBOR_DIGITAL).host;
    const token = await h.as('Sam', { subAccount: 'Acme' }).token('rest');
    for (const target of [sub('Kestrel'), sub('Juniper')]) {
      const d = driverFor(h, 'rest', { host, token, subAccountId: target });
      const [boot, get] = [await d.call('session.boot', { tools: ['contacts.list'] }), await d.call('session.get', { tools: ['contacts.list'] })];
      expect(get.ok, `guard: session.get refuses Sam in another Account's Sub-account: ${said(get)}`).toBe(false);
      expect(code(boot), `session.boot with Sam's token in another Account's Sub-account: ${said(boot)}`).toBe(code(get));
    }
  }, 300_000);

  it("a paused client refuses its own staff's boot as it refuses their session, while the agency still reads it whole", async () => {
    ok(await rest(OWNER, null).call('clients.pause', { id: sub('Acme') }), 'pausing Acme');
    try {
      expect(await holds({ label: "Acme's own User in paused Acme", who: 'Acme User', place: 'Acme', role: { kind: 'user' }, reaches: ['Acme'], look: HARBOR_DIGITAL }), 'paused Acme for its own staff').toBeNull();
      expect(await holds({ label: "Harbor's Owner in paused Acme", who: OWNER, place: 'Acme', role: { kind: 'owner' }, reaches: HARBOR_STAFF_REACH, look: HARBOR_DIGITAL })).not.toBeNull();
    } finally {
      ok(await rest(OWNER, null).call('clients.resume', { id: sub('Acme') }), 'resuming Acme');
    }
  }, 300_000);

  it('a User who reaches no Sub-account reads a frame with none at Account scope, and is refused in each client as session.get refuses', async () => {
    const lee = h.world.user('Lee').id;
    ok(await rest(OWNER, null).call('users.reach.set', { userId: lee, reach: { none: true } }), 'Lee reaches no Sub-account');
    try {
      forget();
      const boot = await holds({ label: 'Lee reaching none at Account scope', who: 'Lee', place: null, role: { kind: 'user' }, reaches: [], look: HARBOR_DIGITAL });
      if (boot) expect(boot.session.subAccounts, 'no Sub-account listed').toEqual([]);
      for (const place of ['Birch', 'Cedar']) expect(await holds({ label: `Lee reaching none in ${place}`, who: 'Lee', place, role: { kind: 'user' }, reaches: [], look: HARBOR_DIGITAL })).toBeNull();
    } finally {
      ok(await rest(OWNER, null).call('users.reach.set', { userId: lee, reach: { subAccountIds: [sub('Birch'), sub('Cedar')] } }), "Lee's reach back");
      forget();
    }
  }, 300_000);

  it("an assistant, an App's key, a Member and no token at all get no boot read; an Operator gets no more than the separate reads give it, and none where they refuse", async () => {
    const contact = ok<{ id: string }>(await rest(OWNER, 'Acme').call('contacts.create', { firstName: 'Tomás', lastName: 'Herrera', email: `tomas.herrera.${SEED}@baysidedental.example` }), 'a patient of Acme');
    const key = ok<{ secret: string; key: { id: string } }>(await rest(OWNER, null).call('keys.create', { name: `Front desk display ${SEED}`, kind: 'scoped', rights: { contacts: ['view'] } }), "Harbor's key");
    const tools = ['contacts.list', 'contacts.create', 'opportunities.list', 'roles.create', 'users.role.set', 'payments.invoices.list', 'wallet.get'];
    const refused: [string, Driver][] = [
      ["Sam's assistant in Acme", h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp')],
      ["Harbor's Owner's assistant at Account scope", h.assistant(OWNER, { subAccount: null }).driver('mcp')],
      ["Harbor's key in Acme", h.app({ id: key.key.id, secret: key.secret }, { subAccount: 'Acme' }).driver('rest')],
      ['no token on Harbor Digital in Acme', h.anonymous(HARBOR_DIGITAL, 'Acme').driver('rest')],
      ['a Member of Acme', h.member('Acme', contact.id).driver('internal')],
    ];
    for (const [who, d] of refused) {
      const boot = await d.call('session.boot', { tools });
      expect(boot.ok, `${who} reads session.boot: ${said(boot)}`).toBe(false);
    }
    for (const [who, d] of refused.slice(0, 3)) {
      const get = await d.call('session.get', { tools });
      expect(code(get), `guard: ${who} reads session.get: ${said(get)}`).toBe('ok');
    }
    const operators: [string, Driver, boolean][] = [
      ['an Operator approved to read in Acme', h.operator('Harbor', { subAccount: 'Acme' }).driver('internal'), true],
      ['an Operator approved to change in Acme', h.operator('Harbor', { subAccount: 'Acme', mode: 'change' }).driver('internal'), true],
      ['an Operator approved in Birch, asking in Acme', h.operator('Harbor', { subAccount: 'Acme', subAccounts: ['Birch'] }).driver('internal'), false],
      ['an Operator no customer approved', h.operator('Harbor', { subAccount: 'Acme', approved: false }).driver('internal'), false],
      ['an Operator whose access was revoked', h.operator('Harbor', { subAccount: 'Acme', revoked: true }).driver('internal'), false],
    ];
    for (const [who, d, approved] of operators) {
      const [boot, get] = [await d.call('session.boot', { tools }), await d.call('session.get', { tools })];
      if (!approved) expect(boot.ok, `${who} reads session.boot: ${said(boot)}`).toBe(false);
      if (!get.ok) {
        expect(boot.ok, `${who}: session.get refuses (${said(get)}), so session.boot does too: ${said(boot)}`).toBe(false);
        continue;
      }
      if (!boot.ok) continue;
      const b = boot.data as BootOut;
      expect(b.session, `${who}: the session part`).toEqual(without(get.data as SessionOut, 'may'));
      expect(sorted(b.may), `${who}: may`).toEqual(sorted((get.data as SessionOut).may ?? []));
      expect(b.theme, `${who}: the look`).toEqual(partOf(await d.call('brands.theme.get', {})));
      expect(b.menu, `${who}: the menu`).toEqual(partOf(await d.call('brands.menu.get', {})));
      const text = JSON.stringify(b);
      const foreign = [h.world.account('Juniper').id, h.world.account('Kestrel').id, h.world.brand(BAY.name).id, sub('Birch'), sub('Cedar'), sub('Kestrel')];
      expect(foreign.filter((id) => text.includes(id)), `${who}: ids of elsewhere`).toEqual([]);
    }
  }, 180_000);

  it('input edges: 201 tools are refused as session.get refuses them; unknown names, repeats and MCP spellings answer as session.get answers them', async () => {
    const d = rest('Sam', 'Acme');
    const many = catalogue.slice(0, 201);
    const [boot, get] = [await d.call('session.boot', { tools: many }), await d.call('session.get', { tools: many })];
    expect(code(boot), `201 tools: ${said(boot)}`).toBe(code(get));
    expect(code(get), 'guard: session.get refuses 201 tools').toBe('invalid_input');
    const odd = ['contacts.list', 'contacts.list', 'contacts_list', 'users_role_set', 'no.such.tool', 'roles.create', 'brands.update', 'session.boot', 'x'.repeat(200)];
    const b = ok<BootOut>(await d.call('session.boot', { tools: odd }), 'odd tools');
    const g = ok<SessionOut>(await d.call('session.get', { tools: odd }), 'odd tools');
    expect(b.may, 'the same tools in the same spellings, once each').toEqual(g.may);
    expect(b.may, 'guard: Sam may list Contacts, by either spelling').toEqual(expect.arrayContaining(['contacts.list', 'contacts_list']));
    expect(b.may, 'Sam may not change Roles or Brands').not.toEqual(expect.arrayContaining(['roles.create']));
    const none = ok<BootOut>(await d.call('session.boot', {}), 'no tools');
    expect(none.may, 'asked about nothing, it names nothing').toEqual([]);
  }, 120_000);
});

describe("an Admin changes a User's Role while the User's session is open", () => {
  it("narrowed: the server refuses the forbidden calls at once and the next boot read follows; widened: the next boot read shows the new items", async () => {
    const admin = rest(ADMIN, null);
    const kim = h.world.user('Kim').id;
    const role = ok<{ id: string }>(
      await admin.call('roles.create', { name: `Reception ${SEED}`, rights: { contacts: ['view', 'create', 'edit'], opportunities: ['view'], conversations: ['view'] } }),
      "Harbor's Admin makes the Reception Role",
    );
    ok(await admin.call('users.role.set', { userId: kim, role: { roleId: role.id } }), 'and gives it to Kim');
    const tab = h.as('Kim', { subAccount: 'Acme', keepSession: true }).driver('rest');
    const tools = ['contacts.list', 'contacts.create', 'opportunities.list', 'payments.invoices.list', 'conversations.list'];
    const menuKeys = (b: BootOut): string[] => (b.menu?.ok ? (b.menu.data as MenuOut).items : []).map((i) => i.key);
    try {
      const before = ok<BootOut>(await tab.call('session.boot', { tools }), "Kim's boot read");
      expect(sorted(before.may), 'before: what the Reception Role allows').toEqual(sorted(['contacts.list', 'contacts.create', 'opportunities.list', 'conversations.list']));
      expect(menuKeys(before), 'before: Opportunities in the menu').toContain('opportunities');
      expect(menuKeys(before), 'before: no Payments in the menu').not.toContain('payments');

      ok(await admin.call('roles.update', { id: role.id, rights: { contacts: ['view', 'edit'], conversations: ['view'] } }), 'the Admin takes away adding Contacts and Opportunities');
      const email = `walk-in.${SEED}@baysidedental.example`;
      const added = await tab.call('contacts.create', { firstName: 'Priya', lastName: 'Raman', email });
      expect(code(added), `adding a Contact at once after: ${said(added)}`).toBe('forbidden');
      const listed = await tab.call('opportunities.list', {});
      expect(code(listed), `listing Opportunities at once after: ${said(listed)}`).toBe('forbidden');
      const found = ok<{ contacts: unknown[] }>(await rest(OWNER, 'Acme').call('contacts.list', { filter: { field: 'email', op: 'is', value: email } }), 'looking for the refused Contact');
      expect(found.contacts, 'no Contact was added').toEqual([]);
      const narrowed = ok<BootOut>(await tab.call('session.boot', { tools }), "Kim's next boot read");
      expect(sorted(narrowed.may), 'narrowed: may follows').toEqual(sorted(['contacts.list', 'conversations.list']));
      expect(menuKeys(narrowed), 'narrowed: Opportunities left the menu').not.toContain('opportunities');
      expect(narrowed.menu, 'narrowed: the menu is brands.menu.get now').toEqual(partOf(await tab.call('brands.menu.get', {})));

      ok(await admin.call('roles.update', { id: role.id, rights: { contacts: ['view', 'create', 'edit'], opportunities: ['view'], conversations: ['view'], payments: ['view'] } }), 'the Admin widens the Role with Payments');
      const widened = ok<BootOut>(await tab.call('session.boot', { tools }), "Kim's boot read after widening");
      expect(sorted(widened.may), 'widened: may shows the new tools').toEqual(sorted(tools));
      expect(menuKeys(widened), 'widened: Opportunities and Payments in the menu').toEqual(expect.arrayContaining(['opportunities', 'payments']));
      expect(code(await tab.call('contacts.create', { firstName: 'Priya', lastName: 'Raman', email })), 'adding the Contact now').toBe('ok');

      ok(await admin.call('users.role.set', { userId: kim, role: { builtIn: 'user' } }), 'the Admin gives Kim the built-in User Role');
      const user = ok<BootOut>(await tab.call('session.boot', { tools: [...tools, 'roles.create'] }), "Kim's boot read as a User");
      expect(sorted(user.may), 'as a User: every tool but Roles').toEqual(sorted(tools));
    } finally {
      await admin.call('users.role.set', { userId: kim, role: { builtIn: 'user' } });
    }
  }, 180_000);
});

describe('a closed Account and a handover (last: each changes the world)', () => {
  it("a closed Account refuses its Owner's boot read wherever session.get is refused", async () => {
    ok(await rest('Owner of Kestrel', null).call('accounts.close', { confirmName: 'Kestrel' }), 'Kestrel closes');
    for (const place of ['Kestrel', null] as const) {
      const d = rest('Owner of Kestrel', place);
      const tools = ['contacts.list', 'accounts.state.get', 'accounts.reopen', 'data-exports.create', 'wallet.get'];
      const [boot, get] = [await d.call('session.boot', { tools }), await d.call('session.get', { tools })];
      expect(code(boot), `closed Kestrel at ${place ?? 'Account scope'}: boot ${said(boot)}, session.get ${said(get)}`).toBe(code(get));
      if (!get.ok || !boot.ok) continue;
      const b = boot.data as BootOut;
      expect(b.session, 'closed Kestrel: the session part').toEqual(without(get.data as SessionOut, 'may'));
      expect(sorted(b.may), 'closed Kestrel: may').toEqual(sorted((get.data as SessionOut).may ?? []));
      expect(b.theme, 'closed Kestrel: the look').toEqual(partOf(await d.call('brands.theme.get', {})));
      if (place !== null) expect(b.menu, 'closed Kestrel: the menu').toEqual(partOf(await d.call('brands.menu.get', {})));
    }
  }, 120_000);

  it("after Birch is handed over to Juniper, its copied staff read Juniper's frame for Birch alone, and Birch's Admin who also works in Cedar reads Harbor's for Cedar alone", async () => {
    const birchAdmin = h.world.user('Birch Admin').id;
    ok(await rest(OWNER, null).call('users.reach.set', { userId: birchAdmin, reach: { subAccountIds: [sub('Birch'), sub('Cedar')] } }), "Birch's Admin also works in Cedar");
    ok(await rest(OWNER, 'Cedar').call('users.role.set', { userId: birchAdmin, role: { builtIn: 'admin' } }), 'as Admin there');
    await h.pools.admin.query("UPDATE accounts SET kind = 'agency' WHERE id = $1", [h.world.account('Juniper').id]);
    const offer = ok<{ id: string }>(await rest(OWNER, null).call('handovers.start', { subAccountId: sub('Birch'), toAccountId: h.world.account('Juniper').id }), 'Harbor offers Birch');
    ok(await rest('Owner of Juniper', null).call('handovers.accept', { id: offer.id }), 'Juniper accepts Birch');
    forget();
    const { rows } = await h.pools.admin.query<{ brand: string }>('SELECT b.name AS brand FROM sub_accounts s JOIN brands b ON b.id = s.brand_id WHERE s.id = $1', [sub('Birch')]);
    const look = rows[0]?.brand ?? 'Juniper';
    for (const who of ['Birch Owner', 'Birch Admin']) {
      const d = h.as(who, { subAccount: 'Birch', brand: 'Juniper' }).driver('rest');
      const tools = chunks(catalogue);
      for (const chunk of tools) {
        const [boot, get] = [await d.call('session.boot', { tools: chunk }), await d.call('session.get', { tools: chunk })];
        expect(code(boot), `${who} in Birch on Juniper: ${said(boot)}`).toBe(code(get));
        if (!get.ok) continue;
        const b = boot.ok ? (boot.data as BootOut) : null;
        expect(b?.session, `${who}: the session part`).toEqual(without(get.data as SessionOut, 'may'));
        expect(sorted(b?.may ?? []), `${who}: may`).toEqual(sorted((get.data as SessionOut).may ?? []));
      }
      const boot = ok<BootOut>(await d.call('session.boot', {}), `${who}'s boot in Birch on Juniper`);
      expect(boot.theme, `${who}: the look`).toEqual(partOf(await d.call('brands.theme.get', {})));
      expect(boot.menu, `${who}: the menu`).toEqual(partOf(await d.call('brands.menu.get', {})));
      expect(boot.session.account.id, `${who}: Juniper's session`).toBe(h.world.account('Juniper').id);
      expect(boot.session.subAccounts.map((s) => s.name), `${who}: Birch alone`).toEqual(['Birch']);
      const text = JSON.stringify(boot);
      for (const [name, id] of [
        ['Harbor', h.world.account('Harbor').id],
        [HARBOR_DIGITAL, h.world.brand(HARBOR_DIGITAL).id],
        [BAY.name, h.world.brand(BAY.name).id],
        ['Acme', sub('Acme')],
        ['Cedar', sub('Cedar')],
      ]) {
        expect(text.includes(id ?? ''), `${who}'s boot in Juniper names ${name}`).toBe(false);
      }
      if (boot.theme.ok) expect((boot.theme.data as { name: string }).name, `${who}: the look of Birch's Brand now`).toBe(look);
    }
    expect(await holds({ label: "Birch's Admin, still Harbor's in Cedar", who: 'Birch Admin', place: 'Cedar', role: { kind: 'admin' }, reaches: ['Cedar'], look: HARBOR_DIGITAL })).not.toBeNull();
    expect(await holds({ label: "Birch's Admin, no longer Harbor's in Birch", who: 'Birch Admin', place: 'Birch', role: { kind: 'admin' }, reaches: [], look: HARBOR_DIGITAL })).toBeNull();
  }, 600_000);
});
