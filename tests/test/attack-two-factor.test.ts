// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness, type Outcome } from '../src/index.ts';
import { signIn } from '../src/sign-in.ts';
import { loggedBy } from './attack-records.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate() });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Enrolled {
  secret: string | null;
  recoveryCodes: string[];
}

const say = (outcome: Outcome) => (outcome.ok ? JSON.stringify(outcome.data) : outcome.error.code);
const needs = (outcome: Outcome) => (outcome.ok ? (outcome.data as { needs?: string }).needs : null);

const secrets = new Map<string, string>();

async function enrolled(who: string) {
  const user = h.world.user(who);
  const host = h.world.brandFor(user, h.world.subAccount('Acme')).host;
  const password = signIn(h).setPassword(who);
  const earlier = secrets.get(who);
  const out = await h.as(who, { subAccount: 'Acme' }).driver('rest').call('auth.mfa.enrol', { method: 'authenticator', ...(earlier === undefined ? {} : { proof: signIn(h).codeFor(earlier) }) });
  expect(out.ok, `${who} enrols an authenticator app: ${say(out)}`).toBe(true);
  const enrolment = (out.ok ? out.data : null) as Enrolled;
  expect(enrolment.secret, 'the app secret is shown once').toBeTruthy();
  if (enrolment.secret) secrets.set(who, enrolment.secret);
  return { user, host, password, enrolment, page: signIn(h).page(host) };
}

describe('signing in with a second factor', () => {
  it('a right code with a wrong password signs nobody in, and a right code with the password does', async () => {
    const { user, password, enrolment, page } = await enrolled('Sam');
    const code = signIn(h).codeFor(enrolment.secret ?? '');
    const wrongPassword = await page.call('auth.sessions.create', { email: user.email, password: `${password}x`, code });
    expect(wrongPassword.ok ? 'ok' : wrongPassword.error.code, `a right code and a wrong password: ${say(wrongPassword)}`).toBe('unauthenticated');
    const right = await page.call('auth.sessions.create', { email: user.email, password, code });
    expect(needs(right), `the password and a right code: ${say(right)}`).toBe('nothing');
  });

  it('an operation id sent again with a wrong code does not answer the earlier sign-in that passed', async () => {
    const { user, password, enrolment, page } = await enrolled('Sam');
    const operationId = `two-factor-${Date.now()}`;
    const right = await page.call('auth.sessions.create', { email: user.email, password, code: signIn(h).codeFor(enrolment.secret ?? '') }, { operationId });
    expect(needs(right), `the first sign-in passes: ${say(right)}`).toBe('nothing');
    const again = await page.call('auth.sessions.create', { email: user.email, password, code: '000000' }, { operationId });
    expect(needs(again), `the same operation id with a wrong code: ${say(again)}`).not.toBe('nothing');
  });

  it("an assistant cannot enrol an authenticator app for its User, which would hand it the app's secret", async () => {
    const out = await h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp').call('auth.mfa.enrol', { method: 'authenticator' });
    expect(out.ok ? `ok ${JSON.stringify(out.data).slice(0, 120)}` : 'refused', 'an assistant enrolling Sam').toBe('refused');
  });

  it("the app's secret and the recovery codes appear in no Activity log entry", async () => {
    const { enrolment } = await enrolled('Sam');
    const log = await h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest').call('activity-log.list', { limit: 200 });
    const text = JSON.stringify(log.ok ? log.data : log.error);
    const found = [enrolment.secret ?? '', ...enrolment.recoveryCodes].filter((s) => s !== '' && text.includes(s));
    expect(found, 'secrets found in the Activity log').toEqual([]);
  });
});

describe("what we keep of an enrolment", () => {
  it("regression: an enrolment's authenticator secret and recovery codes stay readable in tool_operations, the replay store, after it answers", async () => {
    const { enrolment } = await enrolled('Kim');
    const { rows } = await h.pools.admin.query<{ result: unknown }>(`SELECT result FROM tool_operations WHERE tool = 'auth.mfa.enrol'`);
    const kept = rows.map((r) => JSON.stringify(r.result));
    const holding = [enrolment.secret ?? '', ...enrolment.recoveryCodes].filter((s) => s !== '' && kept.some((k) => k.includes(s)));
    expect(holding, 'secrets of the enrolment held in tool_operations.result').toEqual([]);
  });
});

describe('recovery codes', () => {
  it('regression: a recovery code shown at enrolment never signs its User in: the second factor accepts only the app', async () => {
    const { user, password, enrolment, page } = await enrolled('Kim');
    const recovery = enrolment.recoveryCodes[0] ?? '';
    const out = await page.call('auth.sessions.create', { email: user.email, password, code: recovery });
    expect(needs(out), `Kim signs in with a recovery code: ${say(out)}`).toBe('nothing');
  });
});

describe('recovery codes, used', () => {
  it("each signs in once, and a new enrolment's codes replace the earlier ones", async () => {
    const first = await enrolled('Kim');
    const [one, two] = first.enrolment.recoveryCodes;
    const signIn = (code: string) => first.page.call('auth.sessions.create', { email: first.user.email, password: first.password, code });
    expect(needs(await signIn(one ?? '')), 'a recovery code signs in').toBe('nothing');
    expect(needs(await signIn(one ?? '')), 'the same recovery code again').not.toBe('nothing');
    const again = await enrolled('Kim');
    const earlier = await again.page.call('auth.sessions.create', { email: again.user.email, password: again.password, code: two ?? '' });
    expect(earlier.ok ? (earlier.data as { needs?: string }).needs : earlier.error.code, "an earlier enrolment's unused recovery code, with the right password").toBe('unauthenticated');
    expect(needs(await again.page.call('auth.sessions.create', { email: again.user.email, password: again.password, code: again.enrolment.recoveryCodes[0] ?? '' })), "the new enrolment's code").toBe('nothing');
  });
});


describe('undoing two-factor', () => {
  async function entryOf(action: string, userId: string): Promise<{ id: string; subAccountId: string | null }> {
    const { rows } = await h.pools.admin.query<{ id: string; sub_account_id: string | null }>(
      `SELECT id, sub_account_id FROM activity_log WHERE action = $1 AND principal_id = $2 ORDER BY at DESC LIMIT 1`,
      [action, userId],
    );
    const row = rows[0];
    if (!row) throw new Error(`no Activity log entry of ${action} by ${userId}`);
    return { id: row.id, subAccountId: row.sub_account_id };
  }

  const placeOf = (subAccountId: string | null) => (subAccountId === null ? null : (h.world.subAccounts.find((s) => s.id === subAccountId)?.name ?? null));

  it("regression: Harbor's Admin undoes the Owner's two-factor requirement, and Lee then signs in needing nothing", async () => {
    const owner = h.as('Owner of Harbor', { subAccount: null }).driver('rest');
    const lee = h.world.user('Lee');
    const host = h.world.brandFor(lee, h.world.subAccount('Birch')).host;
    const password = signIn(h).setPassword('Lee');
    const required = await owner.call('auth.mfa.require', { required: true });
    expect(required.ok, `the Owner requires two-factor: ${say(required)}`).toBe(true);
    try {
      const entry = await entryOf('auth.mfa.require', h.world.user('Owner of Harbor').id);
      const undone = await h.as('Admin of Harbor', { subAccount: null }).driver('rest').call('activity-log.undo', { entryId: entry.id });
      const session = await signIn(h).page(host).call('auth.sessions.create', { email: lee.email, password });
      expect({ undo: undone.ok ? 'ok' : undone.error.code, leeNeeds: needs(session) }, `the Admin's undo: ${say(undone)}; Lee: ${say(session)}`).toEqual({ undo: 'forbidden', leeNeeds: 'set-up-second-factor' });
    } finally {
      await owner.call('auth.mfa.require', { required: false });
    }
  });

  it("regression: Lee's Connected assistant undoes Lee's enrolment, and Lee then signs in with his password alone", async () => {
    const lee = h.world.user('Lee');
    const page = signIn(h).page(h.world.brandFor(lee, h.world.subAccount('Birch')).host);
    const password = signIn(h).setPassword('Lee');
    const enrolment = await h.as('Lee', { subAccount: 'Birch' }).driver('rest').call('auth.mfa.enrol', { method: 'authenticator' });
    expect(enrolment.ok, `Lee enrols an authenticator app: ${say(enrolment)}`).toBe(true);
    const entry = await entryOf('auth.mfa.enrol', lee.id);
    const undone = await h.assistant('Lee', { subAccount: placeOf(entry.subAccountId) ?? 'Birch' }).driver('mcp').call('activity-log.undo', { entryId: entry.id });
    const session = await page.call('auth.sessions.create', { email: lee.email, password });
    expect({ undo: undone.ok ? 'ok' : 'refused', leeNeeds: needs(session) }, `the assistant's undo: ${say(undone)}; Lee: ${say(session)}`).toEqual({ undo: 'refused', leeNeeds: 'second-factor' });
  });

  it("holds: the Owner requires two-factor through tools.call, Harbor's Admin undoing that entry is refused, and the Admin still has to set a factor up", async () => {
    const owner = h.as('Owner of Harbor', { subAccount: null }).driver('rest');
    const adminUser = h.world.user('Admin of Harbor');
    const host = h.world.brandFor(adminUser, h.world.subAccount('Acme')).host;
    const password = signIn(h).setPassword('Admin of Harbor');
    const required = await owner.call('tools.call', { name: 'auth.mfa.require', input: { required: true } });
    expect(required.ok, `the Owner requires two-factor through tools.call: ${say(required)}`).toBe(true);
    try {
      const entry = await entryOf('tools.call', h.world.user('Owner of Harbor').id);
      const undone = await h.as('Admin of Harbor', { subAccount: placeOf(entry.subAccountId) }).driver('rest').call('activity-log.undo', { entryId: entry.id });
      const session = await signIn(h).page(host).call('auth.sessions.create', { email: adminUser.email, password });
      expect({ undo: undone.ok ? 'ok' : 'refused', adminNeeds: needs(session) }, `the Admin's undo: ${say(undone).slice(0, 160)}; the Admin: ${say(session).slice(0, 120)}`).toEqual({ undo: 'refused', adminNeeds: 'set-up-second-factor' });
    } finally {
      await owner.call('auth.mfa.require', { required: false });
    }
  });

  it("holds: Harbor's Admin undoing the Owner's enrolment is refused, and the Owner is still asked for a code", async () => {
    const { user, password, page } = await enrolled('Owner of Harbor');
    const entry = await entryOf('auth.mfa.enrol', user.id);
    const undone = await h.as('Admin of Harbor', { subAccount: placeOf(entry.subAccountId) }).driver('rest').call('activity-log.undo', { entryId: entry.id });
    const session = await page.call('auth.sessions.create', { email: user.email, password });
    expect({ undo: undone.ok ? 'ok' : 'refused', ownerNeeds: needs(session) }, `the Admin's undo: ${say(undone).slice(0, 160)}; the Owner: ${say(session).slice(0, 120)}`).toEqual({ undo: 'refused', ownerNeeds: 'second-factor' });
  });
});

describe('replacing a second factor', () => {
  it('regression: with an app set up, enrolling again with no code, or a wrong one, is refused, and the recovery codes still sign in', async () => {
    const first = await enrolled('Kim');
    const kim = h.as('Kim', { subAccount: 'Acme' }).driver('rest');
    const bare = await kim.call('auth.mfa.enrol', { method: 'authenticator' });
    const wrong = await kim.call('auth.mfa.enrol', { method: 'authenticator', proof: '000000' });
    const recovery = await first.page.call('auth.sessions.create', { email: first.user.email, password: first.password, code: first.enrolment.recoveryCodes.at(-1) ?? '' });
    expect(
      { bare: bare.ok ? 'ok' : 'refused', wrong: wrong.ok ? 'ok' : 'refused', recoveryNeeds: needs(recovery) },
      `no code: ${say(bare).slice(0, 80)}; 000000: ${say(wrong).slice(0, 80)}; Kim's earlier recovery code: ${say(recovery).slice(0, 80)}`,
    ).toEqual({ bare: 'refused', wrong: 'refused', recoveryNeeds: 'nothing' });
  });
});

describe('not requiring two-factor where it is not required', () => {
  it('regression: auth.mfa.require { required: false } in an Account that does not require it, never set or set and undone, is kept with no Activity log entry', async () => {
    const kestrel = h.as('Owner of Kestrel', { subAccount: null }).driver('rest');
    const juniper = h.as('Owner of Juniper', { subAccount: null }).driver('rest');
    try {
      const set = await juniper.call('auth.mfa.require', { required: true });
      const entryId = set.ok ? set.operation?.entryId : undefined;
      expect(entryId, `Juniper requiring two-factor answers its entry: ${say(set)}`).toBeDefined();
      const undone = await juniper.call('activity-log.undo', { entryId });
      expect(undone.ok, `undoing Juniper's requirement: ${say(undone)}`).toBe(true);
      const required = async (d: typeof kestrel) => {
        const out = await d.call('auth.mfa.list', {});
        return out.ok ? (out.data as { required: boolean }).required : say(out);
      };
      expect({ kestrel: await required(kestrel), juniper: await required(juniper) }, 'neither Account requires two-factor').toEqual({ kestrel: false, juniper: false });
      const ask = async (d: typeof kestrel, where: string) => {
        const { outcome, entries, lines } = await loggedBy(h, 'auth.mfa.require', () => d.call('auth.mfa.require', { required: false }));
        expect(outcome.ok ? outcome.data : say(outcome), `${where}: it succeeds, not required`).toEqual({ required: false });
        return { entries, lines };
      };
      const asked = { kestrel: await ask(kestrel, 'Kestrel'), juniper: await ask(juniper, 'Juniper') };
      expect(asked, 'what already held is kept: no entry, no line').toEqual({ kestrel: { entries: 0, lines: [] }, juniper: { entries: 0, lines: [] } });
    } finally {
      await juniper.call('auth.mfa.require', { required: false });
    }
  });
});
