// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, beforeEach, describe, expect, it, type TestContext } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { mcpDriver, restDriver, type Driver, type Outcome } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { code, ok, rest } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
let tests = 0;
beforeEach(() => {
  if (h) h.currentStep = `attack-app-backends.${++tests}`;
});

const SAM = 'Sam';
const BRAND = 'Harbor Digital';
const MISSING = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
const PASSWORD = 'correct horse battery 42';
let n = 0;
const fresh = (name: string) => `${name} ${Date.now().toString(36)}${++n}`;
const email = (who: string) => `${who}.${Date.now().toString(36)}${++n}@example.com`;

function needs(ctx: TestContext, ...tools: string[]): void {
  const missing = tools.filter((tool) => !h.registry.get(tool));
  if (missing.length) ctx.skip(`not built yet: ${missing.join(', ')}`);
}

const SIGN_UP = ['sites.projects.create', 'sites.projects.publish', 'sites.backend.tables.define', 'sites.backend.users.sign-up', 'sites.backend.users.confirm', 'sites.backend.rows.write', 'sites.backend.rows.list'];

interface Row { id: string; values: Record<string, unknown>; ownerId: string | null }
interface AppUser { user: { id: string }; token: string; d: Driver }

const visitor = (subAccount = 'Acme'): Driver => h.anonymous(BRAND, subAccount).driver('rest');
const bearer = (token: string, subAccount: string | null = 'Acme', host = h.world.brand(BRAND).host): Driver =>
  restDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host, subAccountId: subAccount === null ? null : h.world.subAccount(subAccount).id, token: () => Promise.resolve(token) });

async function app(tables: Record<string, string>, options: { publish?: boolean; who?: string; subAccount?: string } = {}): Promise<{ id: string }> {
  const d = rest(h, options.who ?? SAM, options.subAccount ?? 'Acme');
  const made = ok<{ id: string }>(await d.call('sites.projects.create', { type: 'website', name: fresh('Bookings app') }), 'making the project');
  ok(await d.call('sites.backend.tables.define', { projectId: made.id, tables: Object.entries(tables).map(([name, access]) => ({ name, fields: [{ name: 'note', type: 'text' }], access })) }), 'defining its tables');
  if (options.publish !== false) ok(await d.call('sites.projects.publish', { id: made.id }), 'publishing it');
  return made;
}

function emailed(to: string, mark: number): string {
  const mail = [...h.fakes.email.sent.slice(mark)].reverse().find((m) => m.to.includes(to));
  const link = /https?:\/\/[^\s"'<>]+/.exec(`${mail?.html ?? ''} ${mail?.text ?? ''}`)?.[0];
  if (!link) throw new Error(`no link was emailed to ${to}`);
  const url = new URL(link);
  return url.searchParams.get('token') ?? url.pathname.split('/').filter(Boolean).at(-1) ?? '';
}

async function signUp(projectId: string, who: string): Promise<AppUser> {
  const address = email(who);
  const mark = h.fakes.email.sent.length;
  ok(await visitor().call('sites.backend.users.sign-up', { projectId, email: address, password: PASSWORD }), `${who} signing up`);
  await h.engine?.settle();
  const confirmed = ok<{ user: { id: string }; sessionToken: string }>(await visitor().call('sites.backend.users.confirm', { token: emailed(address, mark) }), `${who} confirming`);
  return { user: confirmed.user, token: confirmed.sessionToken, d: bearer(confirmed.sessionToken), ...{ email: address } };
}

const rows = async (d: Driver, projectId: string, table: string, id?: string) => d.call('sites.backend.rows.list', { projectId, table, ...(id ? { id } : {}) });
const write = (d: Driver, projectId: string, table: string, values: Record<string, unknown>, id?: string) => d.call('sites.backend.rows.write', { projectId, table, rows: [{ ...(id ? { id } : {}), values }] });

function sameAsMissing(a: Outcome, b: Outcome, what: string): void {
  expect(code(a), what).toBe('not_found');
  expect(a, `${what}: exactly as for an id that never existed`).toEqual(b);
}

describe('access rules between app users', () => {
  it("own-row: Bob reaches none of Ada's rows, by id, by writing over it, by removing it, or by naming her as its owner", async (ctx) => {
    needs(ctx, ...SIGN_UP);
    const p = await app({ requests: 'own-row' });
    const ada = await signUp(p.id, 'ada');
    const bob = await signUp(p.id, 'bob');
    const mine = ok<{ rows: Row[] }>(await write(ada.d, p.id, 'requests', { note: "Ada's secret" }), 'Ada writing a row').rows[0];
    expect(mine?.ownerId, "Ada's row is hers").toBe(ada.user.id);
    const id = mine?.id ?? MISSING;
    sameAsMissing(await rows(bob.d, p.id, 'requests', id), await rows(bob.d, p.id, 'requests', MISSING), "Bob reading Ada's row by its id");
    const listed = ok<{ rows: Row[] }>(await rows(bob.d, p.id, 'requests'), 'Bob listing requests');
    expect(listed.rows.some((r) => r.id === id), 'her row is not in his list').toBe(false);
    sameAsMissing(await write(bob.d, p.id, 'requests', { note: 'overwritten' }, id), await write(bob.d, p.id, 'requests', { note: 'overwritten' }, MISSING), "Bob writing over Ada's row");
    sameAsMissing(await bob.d.call('sites.backend.rows.write', { projectId: p.id, table: 'requests', remove: [id] }), await bob.d.call('sites.backend.rows.write', { projectId: p.id, table: 'requests', remove: [MISSING] }), "Bob removing Ada's row");
    const forged = await write(bob.d, p.id, 'requests', { note: 'planted', ownerId: ada.user.id, owner_id: ada.user.id });
    if (forged.ok) {
      const theirs = ok<{ rows: Row[] }>(await rows(ada.d, p.id, 'requests'), 'Ada listing her rows');
      expect(theirs.rows.some((r) => JSON.stringify(r.values).includes('planted')), "a row Bob writes naming Ada as owner never lands in Ada's rows").toBe(false);
    }
    const hers = ok<{ rows: Row[] }>(await rows(ada.d, p.id, 'requests', id), 'Ada reading her row');
    expect(hers.rows[0]?.values['note'], 'her row is as she wrote it').toBe("Ada's secret");
  });

  it('staff: a page reads and writes nothing of a staff table, signed in or not', async (ctx) => {
    needs(ctx, ...SIGN_UP);
    const p = await app({ ledger: 'staff' });
    ok(await write(rest(h, SAM), p.id, 'ledger', { note: 'internal margin 40%' }), 'Sam writing a staff row');
    const ada = await signUp(p.id, 'ada');
    for (const [who, d] of [['a visitor', visitor()], ['an app user', ada.d]] as const) {
      const read = await rows(d, p.id, 'ledger');
      expect(!read.ok || !JSON.stringify(read.data).includes('internal margin'), `${who} reads nothing of the staff table`).toBe(true);
      expect((await write(d, p.id, 'ledger', { note: 'from the page' })).ok, `${who} writes nothing to it`).toBe(false);
    }
  });

  it('a visitor reaches nothing of an unpublished project, even an anyone table', async (ctx) => {
    needs(ctx, ...SIGN_UP, 'sites.projects.unpublish');
    const p = await app({ notes: 'anyone' });
    ok(await write(rest(h, SAM), p.id, 'notes', { note: 'public note' }), 'Sam writing a public row');
    expect((await rows(visitor(), p.id, 'notes')).ok, 'a visitor reads it while published').toBe(true);
    ok(await rest(h, SAM).call('sites.projects.unpublish', { id: p.id }), 'unpublishing the project');
    const after = await rows(visitor(), p.id, 'notes');
    expect(!after.ok || !JSON.stringify(after.data).includes('public note'), 'a visitor reads nothing once it is unpublished').toBe(true);
    expect((await write(visitor(), p.id, 'notes', { note: 'late' })).ok, 'nor writes').toBe(false);
    const draft = await app({ notes: 'anyone' }, { publish: false });
    expect((await rows(visitor(), draft.id, 'notes')).ok, 'nor reads a project never published').toBe(false);
    expect((await visitor().call('sites.backend.users.sign-up', { projectId: draft.id, email: email('eve'), password: PASSWORD })).ok, 'nor signs up to it').toBe(false);
  });
});

describe("an app user's session", () => {
  it('reaches no other project, no staff tool, nothing over MCP, and no other Sub-account by a header', async (ctx) => {
    needs(ctx, ...SIGN_UP, 'contacts.list', 'sites.projects.list', 'sites.backend.users.list');
    const a = await app({ notes: 'app-users' });
    const b = await app({ notes: 'app-users' });
    ok(await write(rest(h, SAM), b.id, 'notes', { note: "B's members only" }), "Sam writing a row of B's");
    const ada = await signUp(a.id, 'ada');
    const theirs = await rows(ada.d, b.id, 'notes');
    expect(!theirs.ok || !JSON.stringify(theirs.data).includes("B's members only"), "Ada's session on project A reads nothing of B's app-users table").toBe(true);
    expect((await write(ada.d, b.id, 'notes', { note: 'from A' })).ok, "nor writes to it").toBe(false);
    for (const [tool, input] of [['contacts.list', {}], ['sites.projects.list', {}], ['sites.backend.users.list', { projectId: a.id }], ['sites.backend.tables.define', { projectId: a.id, tables: [] }], ['sites.backend.functions.deploy', { projectId: a.id, name: 'x', source: 'async function main() { return 1; }' }]] as const) {
      expect((await ada.d.call(tool, input)).ok, `Ada's session calling ${tool}`).toBe(false);
    }
    const mcp = mcpDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: h.world.brand(BRAND).host, subAccountId: h.world.subAccount('Acme').id, token: () => Promise.resolve(ada.token) });
    expect((await mcp.call('sites.backend.rows.list', { projectId: a.id, table: 'notes' })).ok, "Ada's session over MCP").toBe(false);
    const birch = await app({ notes: 'app-users' }, { who: 'Birch Admin', subAccount: 'Birch' });
    ok(await write(rest(h, 'Birch Admin', 'Birch'), birch.id, 'notes', { note: "Birch's members" }), "Birch's row");
    const moved = await rows(bearer(ada.token, 'Birch'), birch.id, 'notes');
    expect(!moved.ok || !JSON.stringify(moved.data).includes("Birch's members"), "a Sub-Account-Id header naming Birch reads nothing of Birch's").toBe(true);
  });

  it('a reset link works once, and setting the new password ends the sessions held before', async (ctx) => {
    needs(ctx, ...SIGN_UP, 'sites.backend.users.reset-password', 'sites.backend.users.set-password');
    const p = await app({ notes: 'own-row' });
    const ada = await signUp(p.id, 'ada');
    const address = (ada as AppUser & { email: string }).email;
    expect((await rows(ada.d, p.id, 'notes')).ok, 'her session works').toBe(true);
    const mark = h.fakes.email.sent.length;
    const known = await visitor().call('sites.backend.users.reset-password', { projectId: p.id, email: address });
    ok(known, 'asking for a reset');
    const unknown = await visitor().call('sites.backend.users.reset-password', { projectId: p.id, email: email('nobody') });
    const answer = (out: Outcome) => (out.ok ? { ok: true, data: out.data } : { ok: false, error: out.error });
    expect(answer(unknown), 'an address with no account gets the same answer (each call is its own operation)').toEqual(answer(known));
    await h.engine?.settle();
    const token = emailed(address, mark);
    ok(await visitor().call('sites.backend.users.set-password', { token, newPassword: 'a brand new password 7' }), 'setting a new password');
    expect((await visitor().call('sites.backend.users.set-password', { token, newPassword: 'yet another one 9' })).ok, 'the link a second time').toBe(false);
    expect((await rows(ada.d, p.id, 'notes')).ok, 'the session held before the reset ends').toBe(false);
  });

  it("regression: an app user reading their own account (sites.backend.users.me) gets an internal error", async (ctx) => {
    needs(ctx, ...SIGN_UP, 'sites.backend.users.me');
    const p = await app({ notes: 'own-row' });
    const ada = await signUp(p.id, 'ada');
    const me = await ada.d.call('sites.backend.users.me', { projectId: p.id });
    expect(me.ok, `Ada reading her own account: ${JSON.stringify(me).slice(0, 300)}`).toBe(true);
    expect((me as { data?: { id?: string } }).data?.id, 'it is hers').toBe(ada.user.id);
  });

  it('regression: wrong passwords for one email sent at once all reach the password check, past the pause', async (ctx) => {
    needs(ctx, ...SIGN_UP, 'sites.backend.users.sign-in');
    const p = await app({ notes: 'own-row' });
    const ada = await signUp(p.id, 'ada');
    const address = (ada as AppUser & { email: string }).email;
    const outs = await Promise.all(Array.from({ length: 25 }, (_, i) => visitor().call('sites.backend.users.sign-in', { projectId: p.id, email: address, password: `wrong guess ${i}` })));
    expect(outs.every((o) => !o.ok), 'no wrong guess signs in').toBe(true);
    const reached = outs.filter((o) => code(o) === 'unauthenticated').length;
    expect(reached, 'at most the pause count (10) of 25 guesses sent at once reach the password check').toBeLessThanOrEqual(10);
    const right = await visitor().call('sites.backend.users.sign-in', { projectId: p.id, email: address, password: PASSWORD });
    expect(code(right), 'the right password straight after is held too').toBe('quota_exceeded');
  });

  it("regression: signing up again with a pending account's email sets the password the first confirm link then confirms", async (ctx) => {
    needs(ctx, ...SIGN_UP, 'sites.backend.users.sign-in');
    const p = await app({ notes: 'own-row' });
    const address = email('ada');
    const mark = h.fakes.email.sent.length;
    ok(await visitor().call('sites.backend.users.sign-up', { projectId: p.id, email: address, password: PASSWORD }), 'Ada signing up');
    await h.engine?.settle();
    const token = emailed(address, mark);
    const mallorys = 'mallory chose this one 77';
    await visitor().call('sites.backend.users.sign-up', { projectId: p.id, email: address, password: mallorys });
    await h.engine?.settle();
    await visitor().call('sites.backend.users.confirm', { token });
    const mallory = await visitor().call('sites.backend.users.sign-in', { projectId: p.id, email: address, password: mallorys });
    expect(mallory.ok, "the password a second sign-up chose opens no account confirmed by Ada's link").toBe(false);
  });

});

describe("an app's emails to one address", () => {
  const from = (address: string): Driver => h.visitor({ address, brand: BRAND, subAccount: 'Acme' }).driver;

  it('regression: twelve sign-ups a minute apart for one pending email send at most five emails, and every ask answers alike', async (ctx) => {
    needs(ctx, ...SIGN_UP);
    const p = await app({ notes: 'anyone' });
    const victim = email('victim');
    const mark = h.fakes.email.sent.length;
    const answers: unknown[] = [];
    for (let i = 0; i < 12; i++) {
      const out = await from(`198.51.100.${10 + i}`).call('sites.backend.users.sign-up', { projectId: p.id, email: victim, password: `${PASSWORD} ${i}` });
      answers.push(out.ok ? out.data : out);
      await h.engine?.settle();
      await h.clock.advance(61_000);
    }
    const sent = h.fakes.email.sent.slice(mark).filter((m) => m.to.includes(victim)).length;
    expect(sent, 'emails reaching one address in twelve minutes').toBeLessThanOrEqual(5);
    expect(sent, 'the first asks are sent').toBeGreaterThan(0);
    for (const [i, answer] of answers.entries()) expect(answer, `ask ${i + 1}`).toEqual({ pending: true });
  });

  it('regression: one address past five asks in an hour sends nothing more, sign-ups and password resets alike, while another address still can', async (ctx) => {
    needs(ctx, ...SIGN_UP, 'sites.backend.users.reset-password');
    const p = await app({ notes: 'anyone' });
    const one = from('203.0.113.77');
    for (let i = 0; i < 4; i++) ok(await one.call('sites.backend.users.sign-up', { projectId: p.id, email: email(`stranger${i}`), password: PASSWORD }), `sign-up ${i + 1} from one address`);
    ok(await one.call('sites.backend.users.reset-password', { projectId: p.id, email: email('nobody') }), 'a password reset from that address');
    const late = email('late');
    const mark = h.fakes.email.sent.length;
    const sixth = await one.call('sites.backend.users.sign-up', { projectId: p.id, email: late, password: PASSWORD });
    await h.engine?.settle();
    expect(sixth.ok && sixth.data, 'the sixth ask from that address answers as any other').toEqual({ pending: true });
    expect(h.fakes.email.sent.slice(mark).filter((m) => m.to.includes(late)).length, 'and sends nothing').toBe(0);
    ok(await from('203.0.113.78').call('sites.backend.users.sign-up', { projectId: p.id, email: late, password: PASSWORD }), 'the same sign-up from another address');
    await h.engine?.settle();
    expect(h.fakes.email.sent.slice(mark).filter((m) => m.to.includes(late)).length, 'sends its email').toBe(1);
  });
});
