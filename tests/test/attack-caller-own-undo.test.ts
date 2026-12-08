// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { asRole, bootRecords, ok } from './attack-records.ts';

const OWNER = 'Owner of Harbor';
const ADMIN = 'Admin of Harbor';
const KESTREL = 'Owner of Kestrel';
const BRAND = 'Harbor Digital';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Audience {
  accountStaff: boolean;
  subAccountUsers: boolean;
  subAccountIds: string[] | null;
  roles: null;
}
interface Announcement {
  id: string;
  body: string;
  audience: Audience;
  subAccountsOutOfReach?: number;
}
interface Credential {
  id: string;
  secret: string;
}

const sub = (name: string): string => h.world.subAccount(name).id;
const user = (name: string): string => h.world.user(name).id;
const rest = (who: string, place: string | null = null): Driver => h.as(who, { subAccount: place }).driver('rest');
const code = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);
const why = (outcome: Outcome): string => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 300)}` : `${outcome.status} ${outcome.error.code}: ${outcome.error.message}`);
const status = (outcome: Outcome): number => (outcome.ok ? 200 : outcome.status);
const said = (outcome: Outcome): string => JSON.stringify(outcome.ok ? outcome.data : outcome.error);

const STAFF: Audience = { accountStaff: true, subAccountUsers: false, subAccountIds: null, roles: null };
const EVERYONE: Audience = { accountStaff: true, subAccountUsers: true, subAccountIds: null, roles: null };
const usersOf = (...names: string[]): Audience => ({ accountStaff: false, subAccountUsers: true, subAccountIds: names.map(sub), roles: null });

async function make(body: string, audience: Audience): Promise<Announcement> {
  return ok<Announcement>(await rest(OWNER).call('announcements.create', { body, audience, publish: true }), `adding "${body}"`);
}

function entryOf(outcome: Outcome, what: string): string {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  const id = (outcome.operation as { entryId?: string } | null)?.entryId;
  if (!id) throw new Error(`${what}: no Activity log entry`);
  return id;
}

const undo = (entryId: string, d: Driver): Promise<Outcome> => d.call('activity-log.undo', { entryId });

async function dismissedBy(who: string, id: string): Promise<boolean> {
  const { rows } = await h.pools.admin.query<{ held: boolean }>(
    "SELECT coalesce(data->'dismissed' ? $2, false) AS held FROM platform_objects WHERE kind = 'announcement-dismissals' AND user_id = $1 AND deleted_at IS NULL",
    [user(who), id],
  );
  return rows[0]?.held === true;
}

async function sees(who: string, place: string | null, id: string): Promise<boolean> {
  const out = await rest(who, place).call('announcements.feed', {});
  return out.ok && (out.data as { announcements: { id: string }[] }).announcements.some((b) => b.id === id);
}

async function ownData(kind: string, who: string): Promise<Record<string, unknown> | null> {
  const { rows } = await h.pools.admin.query<{ data: Record<string, unknown> }>('SELECT data FROM platform_objects WHERE kind = $1 AND user_id = $2 AND deleted_at IS NULL', [kind, user(who)]);
  return rows[0]?.data ?? null;
}

const phoneOf = async (who: string): Promise<unknown> => (await ownData('user-profile', who))?.['phone'] ?? null;

async function keyOf(d: Driver, input: Record<string, unknown>, what: string): Promise<Credential> {
  const made = ok<{ key: { id: string }; secret: string }>(await d.call('keys.create', { name: `${what} ${newId().slice(-6)}`, kind: 'scoped', ...input }), what);
  return { id: made.key.id, secret: made.secret };
}

const atAccount = (credential: Credential): Driver => h.app(credential, { subAccount: null, brand: BRAND }).driver('rest');

async function made(body: string): Promise<number> {
  const out = ok<{ announcements: Announcement[] }>(await rest(OWNER).call('announcements.list', { search: body }), 'the Owner searching');
  return out.announcements.filter((a) => a.body === body).length;
}

interface Said {
  ok: boolean;
  code: string;
  message: string;
  data: Record<string, unknown>;
}

async function connect(who: string, input: Record<string, unknown>): Promise<(name: string, args: Record<string, unknown>) => Promise<Said>> {
  const clientId = `https://assistant.example/${randomUUID()}/client-metadata.json`;
  ok(await rest(who).call('grants.create', { clientId, ...input }), `${who} connecting an assistant`);
  const host = h.world.brand(BRAND).host;
  const subject = h.world.user(who).subject;
  let n = 0;
  return async (name, args) => {
    const token = (await h.provider.issue({ host, clientId, subject, audience: ['shared-dcr-project'] })).accessToken;
    const response = await h.fetch(`https://${host}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } }),
    });
    const body = (await response.json()) as Record<string, unknown>;
    if (response.status !== 200) return { ok: false, code: `http ${response.status}`, message: JSON.stringify(body), data: {} };
    const error = body['error'] as { message?: string } | undefined;
    if (error !== undefined) return { ok: false, code: 'rpc', message: error.message ?? '', data: {} };
    const result = (body['result'] ?? {}) as { isError?: boolean; structuredContent?: Record<string, unknown> };
    if (result.isError === true) {
      const e = (result.structuredContent?.['error'] ?? {}) as { code?: string; message?: string };
      return { ok: false, code: e.code ?? 'none', message: e.message ?? '', data: {} };
    }
    return { ok: true, code: 'ok', message: '', data: result.structuredContent ?? {} };
  };
}

describe('callerOwn on a write: a dismissal is the caller\'s own, and only theirs', () => {
  it('extra fields naming another User (userId, user_id, dismissed) never write Kim\'s dismissals: Kim still reads the banner and nothing of hers is stored', async () => {
    const a = await make('Staff: the car park is resurfaced on Saturday.', STAFF);
    expect(await sees('Kim', null, a.id), 'premise: Kim is shown it').toBe(true);
    const out = await rest('Sam').call('announcements.dismiss', { id: a.id, userId: user('Kim'), user_id: user('Kim'), dismissed: { [a.id]: new Date().toISOString() } });
    expect(status(out), why(out)).toBeLessThan(500);
    expect(await dismissedBy('Kim', a.id), "Kim's dismissals").toBe(false);
    expect(await sees('Kim', null, a.id), 'Kim still reads it').toBe(true);
    if (out.ok) expect(await dismissedBy('Sam', a.id), 'taken, it is Sam\'s own').toBe(true);
  });

  it('a Sub-account User at Account scope, who holds no Account Role, dismisses neither the staff\'s nor everyone\'s: not found, and nothing is stored for them', async () => {
    const staff = await make('Staff: the quarterly review moves to Thursday.', STAFF);
    const everyone = await make('Everyone: the help centre has a new search.', EVERYONE);
    for (const a of [staff, everyone]) {
      const out = await rest('Acme User', null).call('announcements.dismiss', { id: a.id });
      expect(code(out), why(out)).toBe('not_found');
      expect(await dismissedBy('Acme User', a.id)).toBe(false);
    }
    expect(await sees('Acme User', 'Acme', everyone.id), 'still shown to them in Acme').toBe(true);
  });

  it("nobody else undoes Sam's dismissal (Kim, Harbor's Admin, Sam's own assistant, the Owner's master key), each refused below 500, and Sam stays dismissed", async () => {
    const a = await make('Staff: payroll questions go to the new finance inbox.', STAFF);
    const entry = entryOf(await rest('Sam').call('announcements.dismiss', { id: a.id }), "Sam's dismissal");
    const master = ok<{ key: { id: string }; secret: string }>(await rest(OWNER).call('keys.create', { name: 'Harbor automation', kind: 'master' }), 'a master key');
    const others: [string, Driver][] = [
      ['Kim', rest('Kim')],
      ["Harbor's Admin", rest(ADMIN)],
      ["Sam's assistant", h.assistant('Sam', { subAccount: null }).driver('mcp')],
      ['the master key', atAccount({ id: master.key.id, secret: master.secret })],
    ];
    for (const [who, d] of others) {
      const out = await undo(entry, d);
      expect(out.ok, `${who}: ${why(out)}`).toBe(false);
      expect(status(out), `${who}: ${why(out)}`).toBeLessThan(500);
    }
    expect(await dismissedBy('Sam', a.id)).toBe(true);
    expect(await sees('Sam', null, a.id)).toBe(false);
  });

  it("Acme's Admin does not undo Acme User's dismissal in Acme, and Acme User stays dismissed", async () => {
    const a = await make('Acme: the front door code changes on Monday.', usersOf('Acme'));
    const entry = entryOf(await rest('Acme User', 'Acme').call('announcements.dismiss', { id: a.id }), "Acme User's dismissal");
    const out = await undo(entry, rest('Acme Admin', 'Acme'));
    expect(out.ok, why(out)).toBe(false);
    expect(status(out), why(out)).toBeLessThan(500);
    expect(await dismissedBy('Acme User', a.id)).toBe(true);
  });

  it('a User with Contacts view can dismiss a banner, and can undo that dismissal once granted Contacts edit', async () => {
    const a = await make('Staff: the new rota starts next week.', STAFF);
    const entry = await asRole(h, 'Sam', { rights: { contacts: ['view'] } }, async () => {
      expect(await sees('Sam', null, a.id), 'premise: Sam is shown it').toBe(true);
      const dismissed = await rest('Sam').call('announcements.dismiss', { id: a.id });
      expect(code(dismissed), why(dismissed)).toBe('ok');
      const id = entryOf(dismissed, 'the dismissal');
      const out = await undo(id, rest('Sam'));
      expect(code(out), why(out)).toBe('forbidden');
      expect(await dismissedBy('Sam', a.id)).toBe(true);
      expect(await sees('Sam', null, a.id)).toBe(false);
      return id;
    });
    await asRole(h, 'Sam', { rights: { contacts: ['view', 'edit'] } }, async () => {
      const out = await undo(entry, rest('Sam'));
      expect(code(out), why(out)).toBe('ok');
      expect(await dismissedBy('Sam', a.id)).toBe(false);
      expect(await sees('Sam', null, a.id)).toBe(true);
    });
  });
});

describe("ownerOf: a User's own Account-level objects at Account scope", () => {
  it("Sam undoes his own preferences, Notification choices and menu pins; the Owner, Harbor's Admin and Kim are refused below 500 and each stays as Sam set it", async () => {
    const before = (await ownData('preferences', 'Sam'))?.['timeZone'];
    const zone = before === 'Europe/Lisbon' ? 'Europe/Dublin' : 'Europe/Lisbon';
    const prefs = await rest('Sam').call('users.preferences.set', { timeZone: zone });
    const prefsEntry = entryOf(prefs, "Sam's time zone");
    const choices = await rest('Sam').call('notifications.preferences.set', { choices: [{ kind: 'mention', push: false }] });
    const choicesEntry = entryOf(choices, "Sam's Notification choices");
    const choicesNow = JSON.stringify(await ownData('notification-choices', 'Sam'));
    const pinsEntry = entryOf(await rest('Sam').call('menu.pins.set', { pins: ['contacts', 'settings'] }), "Sam's menu pins");
    const pinsNow = JSON.stringify(await ownData('menu-pins', 'Sam'));
    for (const who of [OWNER, ADMIN, 'Kim']) {
      for (const [what, entry] of [
        ['preferences', prefsEntry],
        ['Notification choices', choicesEntry],
        ['menu pins', pinsEntry],
      ] as const) {
        const out = await undo(entry, rest(who));
        expect(out.ok, `${who} undoing Sam's ${what}: ${why(out)}`).toBe(false);
        expect(status(out), `${who} undoing Sam's ${what}: ${why(out)}`).toBeLessThan(500);
      }
    }
    expect((await ownData('preferences', 'Sam'))?.['timeZone']).toBe(zone);
    expect(JSON.stringify(await ownData('notification-choices', 'Sam'))).toBe(choicesNow);
    expect(JSON.stringify(await ownData('menu-pins', 'Sam'))).toBe(pinsNow);
    const own = await undo(prefsEntry, rest('Sam'));
    expect(code(own), why(own)).toBe('ok');
    expect((await ownData('preferences', 'Sam'))?.['timeZone'] ?? null).toBe(before ?? null);
    const ownChoices = await undo(choicesEntry, rest('Sam'));
    expect(code(ownChoices), why(ownChoices)).toBe('ok');
    const ownPins = await undo(pinsEntry, rest('Sam'));
    expect(code(ownPins), why(ownPins)).toBe('ok');
  });

  it("Harbor's Admin sets Sam's phone: Kim cannot undo it, Sam cannot undo the Admin's change to Kim's phone, and Sam may undo the change to his own (as users.update lets him set it himself)", async () => {
    const samsBefore = await phoneOf('Sam');
    const toSam = await rest(ADMIN).call('users.update', { userId: user('Sam'), phone: '+12025550188' });
    const toKim = await rest(ADMIN).call('users.update', { userId: user('Kim'), phone: '+12025550189' });
    const samEntry = entryOf(toSam, "the Admin setting Sam's phone");
    const kimEntry = entryOf(toKim, "the Admin setting Kim's phone");
    const byKim = await undo(samEntry, rest('Kim'));
    expect(byKim.ok, `Kim undoing Sam's: ${why(byKim)}`).toBe(false);
    expect(status(byKim)).toBeLessThan(500);
    const bySam = await undo(kimEntry, rest('Sam'));
    expect(bySam.ok, `Sam undoing Kim's: ${why(bySam)}`).toBe(false);
    expect(status(bySam)).toBeLessThan(500);
    expect(await phoneOf('Sam')).toBe('+12025550188');
    expect(await phoneOf('Kim')).toBe('+12025550189');
    const own = await undo(samEntry, rest('Sam'));
    expect(code(own), why(own)).toBe('ok');
    expect(await phoneOf('Sam')).toBe(samsBefore);
  });

  it("second layer: Kim's dismissal entry rewritten in the log to name Sam as its User is still refused to Sam (the definer writes only Sam's own), below 500, and Kim stays dismissed", async () => {
    const a = await make('Staff: the kitchen is closed for cleaning on Friday.', STAFF);
    const entry = entryOf(await rest('Kim').call('announcements.dismiss', { id: a.id }), "Kim's dismissal");
    const forged = await h.pools.admin.query(
      `UPDATE activity_log_lines SET
         before = CASE WHEN before IS NULL THEN NULL ELSE jsonb_set(before, '{userId}', to_jsonb($2::text)) END,
         after = CASE WHEN after IS NULL THEN NULL ELSE jsonb_set(after, '{userId}', to_jsonb($2::text)) END
       WHERE entry_id = $1 AND record_kind LIKE '%announcement-dismissals%'`,
      [entry, user('Sam')],
    );
    expect(forged.rowCount, 'premise: the line was rewritten').toBeGreaterThan(0);
    const out = await undo(entry, rest('Sam'));
    expect(out.ok, why(out)).toBe(false);
    expect(status(out), why(out)).toBeLessThan(500);
    expect(why(out), "refused by the definer, past ownerOf").toMatch(/changes their own|is not the/);
    expect(await dismissedBy('Kim', a.id)).toBe(true);
  });

  it("second layer: Sam's dismissal entry given a second line, Kim's dismissals (as logged, then rewritten to name Sam), is undone whole or not at all: refused below 500 and both stay dismissed", async () => {
    for (const rename of [false, true]) {
      const a = await make(`Staff: fire drill on Tuesday at 10:00 (${rename ? 'renamed' : 'as logged'}).`, STAFF);
      const kims = entryOf(await rest('Kim').call('announcements.dismiss', { id: a.id }), "Kim's dismissal");
      const sams = entryOf(await rest('Sam').call('announcements.dismiss', { id: a.id }), "Sam's dismissal");
      const added = await h.pools.admin.query(
        `INSERT INTO activity_log_lines (account_id, entry_id, line, sub_account_id, record_kind, record_id, before, after, version_before, version_after)
         SELECT k.account_id, $2, (SELECT max(line) + 1 FROM activity_log_lines WHERE account_id = k.account_id AND entry_id = $2), k.sub_account_id, k.record_kind, k.record_id,
                CASE WHEN $3 AND k.before IS NOT NULL THEN jsonb_set(k.before, '{userId}', to_jsonb($4::text)) ELSE k.before END,
                CASE WHEN $3 AND k.after IS NOT NULL THEN jsonb_set(k.after, '{userId}', to_jsonb($4::text)) ELSE k.after END,
                k.version_before, k.version_after
           FROM activity_log_lines k WHERE k.entry_id = $1 AND k.record_kind LIKE '%announcement-dismissals%'`,
        [kims, sams, rename, user('Sam')],
      );
      expect(added.rowCount, 'premise: the line was added').toBe(1);
      const out = await undo(sams, rest('Sam'));
      expect(out.ok, `${rename ? 'renamed' : 'as logged'}: ${why(out)}`).toBe(false);
      expect(status(out), why(out)).toBeLessThan(500);
      expect(why(out), rename ? 'refused by the definer, past ownerOf' : 'refused for manage-settings').toMatch(rename ? /changes their own|is not the/ : /manage-settings/);
      expect(await dismissedBy('Sam', a.id), `${rename ? 'renamed' : 'as logged'}: Sam`).toBe(true);
      expect(await dismissedBy('Kim', a.id), `${rename ? 'renamed' : 'as logged'}: Kim`).toBe(true);
    }
  });
});

describe('reachesWholeAccount: only a caller that reaches every Sub-account announces to all of them', () => {
  const MANAGES = { rights: { settings: ['view', 'manage-settings'] as const } };
  const KEY_RIGHTS = { settings: ['view', 'manage-settings'] };

  it("a key the Owner makes for the whole Account announces to every Sub-account; a key naming Acme does not, at Account scope or in Acme, and lists no Sub-account beyond Acme", async () => {
    const whole = await keyOf(rest(OWNER), { rights: KEY_RIGHTS }, 'whole Account');
    const control = 'Everyone: planned maintenance on Sunday (whole key).';
    const ok1 = await atAccount(whole).call('announcements.create', { body: control, audience: EVERYONE, publish: true });
    expect(code(ok1), `control: ${why(ok1)}`).toBe('ok');

    const acmeKey = await keyOf(rest(OWNER), { rights: KEY_RIGHTS, subAccountIds: [sub('Acme')] }, 'Acme only');
    const keys = ok<{ keys: { id: string; subAccountIds: string[] | null }[] }>(await rest(OWNER).call('keys.list', {}), 'keys');
    expect(keys.keys.find((k) => k.id === acmeKey.id)?.subAccountIds, 'premise: the key names Acme').toEqual([sub('Acme')]);
    const body = 'Everyone: planned maintenance on Sunday (Acme key).';
    for (const [where, d] of [
      ['at Account scope', atAccount(acmeKey)],
      ['in Acme', h.app(acmeKey, { subAccount: 'Acme' }).driver('rest')],
    ] as const) {
      const out = await d.call('announcements.create', { body, audience: EVERYONE, publish: true });
      expect(out.ok, `${where}: ${why(out)}`).toBe(false);
    }
    expect(await made(body)).toBe(0);
    const both = await make('Acme and Birch: new invoices template.', usersOf('Acme', 'Birch'));
    const listed = await atAccount(acmeKey).call('announcements.list', {});
    expect(said(listed), 'the Acme key reads no Birch id').not.toContain(sub('Birch'));
    const got = await atAccount(acmeKey).call('announcements.get', { id: both.id });
    expect(said(got), 'the Acme key reads no Birch id').not.toContain(sub('Birch'));
  });

  it('an App the Owner installs for the whole Account announces to every Sub-account; one installed for Acme does not, and reads no Birch id', async () => {
    const scopes = ['settings.view', 'settings.manage-settings'];
    const developerApp = ok<{ id: string }>(
      await rest(OWNER).call('developer-apps.create', { name: `Announcer ${newId().slice(-6)}`, redirectUris: ['https://apps.example/callback'], scopes }),
      'registering a developer app',
    ).id;
    const install = async (input: Record<string, unknown>, what: string): Promise<Credential> => {
      const installed = ok<{ app: { id: string }; credential: { token: string } }>(await rest(OWNER).call('apps.install', { developerAppId: developerApp, scopes, ...input }), what);
      return { id: installed.app.id, secret: installed.credential.token };
    };
    const whole = await install({}, 'installing for the whole Account');
    const control = await atAccount(whole).call('announcements.create', { body: 'Everyone: the App announces (whole Account).', audience: EVERYONE, publish: true });
    expect(code(control), `control: ${why(control)}`).toBe('ok');
    const acme = await install({ subAccountIds: [sub('Acme')] }, 'installing for Acme');
    const body = 'Everyone: the App installed for Acme announces to all.';
    for (const [where, d] of [
      ['at Account scope', atAccount(acme)],
      ['in Acme', h.app(acme, { subAccount: 'Acme' }).driver('rest')],
    ] as const) {
      const out = await d.call('announcements.create', { body, audience: EVERYONE, publish: true });
      expect(out.ok, `${where}: ${why(out)}`).toBe(false);
    }
    expect(await made(body)).toBe(0);
    const both = await make('Acme and Birch: the App reads this.', usersOf('Acme', 'Birch'));
    expect(said(await atAccount(acme).call('announcements.get', { id: both.id }))).not.toContain(sub('Birch'));
  });

  it("Kim, reaching Acme alone, makes a key at Account scope naming nothing: it reaches Acme alone and announces to no other Sub-account", async () => {
    const body = "Everyone: Kim's key announcing to all.";
    await asRole(h, 'Kim', MANAGES, async () => {
      const key = await keyOf(rest('Kim'), { rights: KEY_RIGHTS }, "Kim's key");
      const keys = ok<{ keys: { id: string; subAccountIds: string[] | null }[] }>(await rest(OWNER).call('keys.list', {}), 'keys');
      expect(keys.keys.find((k) => k.id === key.id)?.subAccountIds, "premise: Kim's key names Acme alone").toEqual([sub('Acme')]);
      const out = await atAccount(key).call('announcements.create', { body, audience: EVERYONE, publish: true });
      expect(out.ok, why(out)).toBe(false);
      const birch = await atAccount(key).call('announcements.create', { body, audience: usersOf('Birch'), publish: true });
      expect(birch.ok, why(birch)).toBe(false);
    });
    expect(await made(body)).toBe(0);
  });

  it('a key naming a Sub-account now in the trash, and one naming a Sub-account handed over to Kestrel, announce to no Sub-account of Harbor', async () => {
    const trashed = ok<{ id: string; name: string }>(await rest(OWNER).call('clients.create', { name: 'Riverside Florist', timeZone: 'America/Chicago' }), 'a client to trash');
    const handed = ok<{ id: string }>(await rest(OWNER).call('clients.create', { name: 'Hilltop Physio', timeZone: 'America/Chicago' }), 'a client to hand over');
    const trashedKey = await keyOf(rest(OWNER), { rights: KEY_RIGHTS, subAccountIds: [trashed.id] }, 'trashed client');
    const handedKey = await keyOf(rest(OWNER), { rights: KEY_RIGHTS, subAccountIds: [handed.id] }, 'handed-over client');
    ok(await rest(OWNER).call('clients.delete', { id: trashed.id, confirmName: trashed.name }), 'trashing it');
    const offer = ok<{ id: string }>(await rest(OWNER).call('handovers.start', { subAccountId: handed.id, toAccountId: h.world.account('Kestrel').id }), 'offering it to Kestrel');
    ok(await rest(KESTREL).call('handovers.accept', { id: offer.id }), 'Kestrel accepts');
    try {
      const body = 'Everyone: a key whose Sub-account left announcing to all.';
      for (const [what, key] of [
        ['trashed', trashedKey],
        ['handed over', handedKey],
      ] as const) {
        const out = await atAccount(key).call('announcements.create', { body, audience: EVERYONE, publish: true });
        expect(out.ok, `${what}: ${why(out)}`).toBe(false);
        expect(status(out), `${what}: ${why(out)}`).toBeLessThan(500);
      }
      expect(await made(body)).toBe(0);
    } finally {
      ok(await rest(OWNER).call('clients.restore', { id: trashed.id }), 'restoring it');
    }
  });

  it("the Owner's assistant under a Grant naming Acme and Birch announces to no Sub-account (every one, or Cedar), and reads no Cedar id", async () => {
    const call = await connect(OWNER, { subAccountIds: [sub('Acme'), sub('Birch')], access: 'full' });
    const body = 'Everyone: an assistant naming two Sub-accounts announcing to all.';
    for (const audience of [EVERYONE, usersOf('Cedar')]) {
      const out = await call('actions_run_write', { action: 'announcements.create', input: { body, audience, publish: true } });
      expect(out.ok, `${JSON.stringify(audience.subAccountIds)}: ${out.code} ${out.message}`).toBe(false);
    }
    expect(await made(body)).toBe(0);
    const cedar = await make('Birch and Cedar: new card terminals.', usersOf('Birch', 'Cedar'));
    const listed = await call('actions_run_read', { action: 'announcements.list', input: {} });
    expect(JSON.stringify(listed), 'no Cedar id').not.toContain(sub('Cedar'));
    const got = await call('actions_run_read', { action: 'announcements.get', input: { id: cedar.id } });
    expect(JSON.stringify(got), 'no Cedar id').not.toContain(sub('Cedar'));
  });

  it("Lee (Birch and Cedar) and his assistant under a whole-Account Grant announce to Birch but never to every Sub-account, and read no Acme id", async () => {
    const both = await make('Acme and Birch: holiday opening hours.', usersOf('Acme', 'Birch'));
    const body = "Everyone: Lee's assistant announcing to all.";
    await asRole(h, 'Lee', { rights: { contacts: ['view'], settings: ['view', 'manage-settings'] } }, async () => {
      const call = await connect('Lee', { accountScope: true, access: 'full' });
      const every = await call('actions_run_write', { action: 'announcements.create', input: { body, audience: EVERYONE, publish: true } });
      expect(every.ok, `${every.code} ${every.message}`).toBe(false);
      const own = await rest('Lee').call('announcements.create', { body, audience: EVERYONE, publish: true });
      expect(own.ok, `Lee himself: ${why(own)}`).toBe(false);
      const birch = await call('actions_run_write', { action: 'announcements.create', input: { body: 'Birch: new parking rules.', audience: usersOf('Birch'), publish: true } });
      expect(birch.ok, `control, Birch alone: ${birch.code} ${birch.message}`).toBe(true);
      const got = await call('actions_run_read', { action: 'announcements.get', input: { id: both.id } });
      expect(got.ok, `${got.code} ${got.message}`).toBe(true);
      expect(JSON.stringify(got), 'no Acme id').not.toContain(sub('Acme'));
      expect(said(await rest('Lee').call('announcements.get', { id: both.id })), 'no Acme id').not.toContain(sub('Acme'));
    });
    expect(await made(body)).toBe(0);
  });

  it('a master key and a whole-Account key make no key: a new key\'s reach stays the acting User\'s alone', async () => {
    const master = ok<{ key: { id: string }; secret: string }>(await rest(OWNER).call('keys.create', { name: 'Harbor sync', kind: 'master' }), 'a master key');
    const whole = await keyOf(rest(OWNER), { rights: KEY_RIGHTS }, 'whole Account');
    for (const [what, credential] of [
      ['the master key', { id: master.key.id, secret: master.secret }],
      ['the whole-Account key', whole],
    ] as const) {
      const d = atAccount(credential);
      for (const input of [{ name: 'Made by a key', kind: 'master' }, { name: 'Made by a key', kind: 'scoped', rights: { contacts: ['view'] } }]) {
        const out = await d.call('keys.create', input);
        expect(out.ok, `${what} making a ${input.kind} key: ${why(out)}`).toBe(false);
      }
    }
  });
});

describe("announcements' audiences: staff who reach Acme alone learn no other Sub-account", () => {
  const MANAGES = { rights: { settings: ['view', 'manage-settings'] as const } };

  it('Kim reads an announcement for Acme and Birch by list and get with Acme alone and one out of reach, and no refusal of hers names Birch', async () => {
    const a = await make('Acme and Birch: the new booking page is live.', usersOf('Acme', 'Birch'));
    const full = ok<Announcement>(await rest(OWNER).call('announcements.get', { id: a.id }), "the Owner's read");
    expect(full.audience.subAccountIds, 'premise: Birch is in the audience').toEqual(expect.arrayContaining([sub('Acme'), sub('Birch')]));
    await asRole(h, 'Kim', MANAGES, async () => {
      const got = ok<Announcement>(await rest('Kim').call('announcements.get', { id: a.id }), "Kim's read");
      expect([got.audience.subAccountIds, got.subAccountsOutOfReach]).toEqual([[sub('Acme')], 1]);
      const listed = await rest('Kim').call('announcements.list', {});
      expect(said(listed)).not.toContain(sub('Birch'));
      for (const [tool, input] of [
        ['announcements.update', { id: a.id, body: 'Changed by Kim.' }],
        ['announcements.update', { id: a.id, audience: usersOf('Acme') }],
        ['announcements.unpublish', { id: a.id }],
        ['announcements.delete', { id: a.id }],
      ] as const) {
        const out = await rest('Kim').call(tool, input);
        expect(out.ok, `${tool}: ${why(out)}`).toBe(false);
        expect(said(out), tool).not.toContain(sub('Birch'));
      }
    });
  });

  it("Kim, reaching Acme alone, refused an undo of the Owner's announcement for Acme and Birch, reads no Birch id in the refusal", async () => {
    const created = await rest(OWNER).call('announcements.create', { body: 'Acme and Birch: the loyalty card launches.', audience: usersOf('Acme', 'Birch'), publish: true });
    ok<Announcement>(created, 'adding it');
    await asRole(h, 'Kim', MANAGES, async () => {
      const undone = await undo(entryOf(created, 'the create'), rest('Kim'));
      expect(undone.ok, why(undone)).toBe(false);
      expect(said(undone)).not.toContain(sub('Birch'));
    });
  });

  it("Kim, a plain User reaching Acme alone, reads Birch's id in an announcement's own history: activity-log.list with its recordId shows the logged audience whole, as no accountLoggedAs hook keeps announcement lines to the reader's reach (activity.ts:1063, announcements register none)", async () => {
    const a = await make('Acme and Birch: price list updated.', usersOf('Acme', 'Birch'));
    const ownerLog = await rest(OWNER).call('activity-log.list', { recordId: a.id });
    expect(said(ownerLog), "premise: the Owner's log holds Birch's id").toContain(sub('Birch'));
    const kims = ok<Announcement>(await rest('Kim').call('announcements.get', { id: a.id }), "Kim's read");
    expect([kims.audience.subAccountIds, kims.subAccountsOutOfReach], 'premise: Kim reaches Acme alone').toEqual([[sub('Acme')], 1]);
    const history = await rest('Kim').call('activity-log.list', { recordId: a.id });
    expect(said(history), `its history: ${why(history)}`).not.toContain(sub('Birch'));
  });

  it("Kim with manage-settings, reaching Acme alone, reads Birch's id in the whole Account log's announcement entries (activity-log.list at Account scope shows announcement lines whole, activity.ts:1063)", async () => {
    const a = await make('Acme and Birch: new opening hours on Sunday.', usersOf('Acme', 'Birch'));
    await asRole(h, 'Kim', { rights: { contacts: ['view'], settings: ['view', 'manage-settings'] } }, async () => {
      const kims = ok<Announcement>(await rest('Kim').call('announcements.get', { id: a.id }), "Kim's read");
      expect(kims.subAccountsOutOfReach, 'premise: Kim reaches Acme alone').toBe(1);
      const whole = await rest('Kim').call('activity-log.list', { action: 'announcements.create' });
      expect(said(whole), 'premise: the log lists the announcement').toContain(a.id);
      expect(said(whole), `the whole log: ${why(whole)}`).not.toContain(sub('Birch'));
    });
  });
});

interface LogLine {
  recordKind: string;
  recordId: string;
  before: unknown;
  after: unknown;
}

function linesOf(outcome: Outcome, id: string, action: string): LogLine[] {
  const entries = outcome.ok ? ((outcome.data as { entries?: { action: string; lines: LogLine[] }[] }).entries ?? []) : [];
  return entries.filter((e) => e.action === action).flatMap((e) => e.lines.filter((l) => l.recordId === id && l.recordKind === 'platform.announcement'));
}

function withoutIds(snapshot: unknown): unknown {
  if (snapshot === null || typeof snapshot !== 'object') return snapshot;
  const s = snapshot as { audience?: Record<string, unknown> };
  if (s.audience === undefined) return snapshot;
  const audience = { ...s.audience };
  delete audience['subAccountIds'];
  return { ...s, audience };
}

const idsIn = (snapshot: unknown): unknown => (snapshot as { audience?: { subAccountIds?: unknown } } | null)?.audience?.subAccountIds;

describe("announcement lines in the Activity log (accountLoggedAs): each reader sees only the audience Sub-accounts they reach", () => {
  const MANAGES = { rights: { contacts: ['view'] as const, settings: ['view', 'manage-settings'] as const } };
  const KEY_RIGHTS = { contacts: ['view'], settings: ['view', 'manage-settings'] };

  it("control for the flipped history pin: Kim's history call is ok, holds the announcement's line with Acme's id, and no Birch id", async () => {
    const a = await make('Acme and Birch: the spring menu is out.', usersOf('Acme', 'Birch'));
    const history = await rest('Kim').call('activity-log.list', { recordId: a.id });
    expect(code(history), why(history)).toBe('ok');
    const lines = linesOf(history, a.id, 'announcements.create');
    expect(lines.length, `the create line: ${said(history).slice(0, 400)}`).toBe(1);
    expect(idsIn(lines[0]?.after)).toEqual([sub('Acme')]);
    expect(said(history)).not.toContain(sub('Birch'));
  });

  it("the Owner and Harbor's Admin still read every audience id: the history, the Account's own log and the whole log (wholeAccount)", async () => {
    const a = await make('Acme, Birch and Cedar: the new phone line.', usersOf('Acme', 'Birch', 'Cedar'));
    for (const who of [OWNER, ADMIN]) {
      for (const input of [{ recordId: a.id }, { action: 'announcements.create' }, { action: 'announcements.create', wholeAccount: true }, { action: 'announcements.create', wholeAccount: false }]) {
        const out = await rest(who).call('activity-log.list', input);
        const lines = linesOf(out, a.id, 'announcements.create');
        expect(lines.length, `${who} ${JSON.stringify(input)}: ${why(out)}`).toBe(1);
        expect(idsIn(lines[0]?.after), `${who} ${JSON.stringify(input)}`).toEqual([sub('Acme'), sub('Birch'), sub('Cedar')]);
      }
    }
  });

  it('Kim with manage-settings, wholeAccount true and false and from inside Acme, reads the line with Acme alone', async () => {
    const a = await make('Acme and Birch: the new returns policy.', usersOf('Acme', 'Birch'));
    await asRole(h, 'Kim', MANAGES, async () => {
      for (const input of [{ action: 'announcements.create', wholeAccount: true }, { action: 'announcements.create', wholeAccount: false }, { recordId: a.id, wholeAccount: true }]) {
        const out = await rest('Kim').call('activity-log.list', input);
        const lines = linesOf(out, a.id, 'announcements.create');
        expect(lines.length, `${JSON.stringify(input)}: ${why(out)}`).toBe(1);
        expect(idsIn(lines[0]?.after), JSON.stringify(input)).toEqual([sub('Acme')]);
        expect(said(out), JSON.stringify(input)).not.toContain(sub('Birch'));
      }
      const inAcme = await rest('Kim', 'Acme').call('activity-log.list', { recordId: a.id });
      expect(status(inAcme), why(inAcme)).toBeLessThan(500);
      expect(said(inAcme), 'from inside Acme').not.toContain(sub('Birch'));
    });
  });

  it("the hook adds no id and changes nothing else: Kim's create and update lines equal the Owner's but for the audience's ids, a subset of the Owner's; an audience naming none stays null", async () => {
    const a = await make('Acme and Birch: the shop opens at nine.', usersOf('Acme', 'Birch'));
    ok(await rest(OWNER).call('announcements.update', { id: a.id, body: 'Acme and Cedar: the shop opens at ten.', audience: usersOf('Acme', 'Cedar') }), 'the Owner changing it');
    const staff = await make('Staff: the team lunch is on Friday.', STAFF);
    const birchOnly = await make('Birch: the car park is closed on Monday.', usersOf('Birch'));
    const owners = await rest(OWNER).call('activity-log.list', { recordId: a.id });
    expect(code(owners), why(owners)).toBe('ok');
    const kims = await rest('Kim').call('activity-log.list', { recordId: a.id });
    expect(code(kims), why(kims)).toBe('ok');
    expect(said(kims)).not.toContain(sub('Birch'));
    expect(said(kims)).not.toContain(sub('Cedar'));
    for (const action of ['announcements.create', 'announcements.update']) {
      const theirs = linesOf(owners, a.id, action);
      const hers = linesOf(kims, a.id, action);
      expect(hers.length, `${action}: ${said(kims).slice(0, 400)}`).toBe(theirs.length);
      expect(hers.length, `${action} is logged`).toBeGreaterThan(0);
      for (const [i, line] of hers.entries()) {
        const owner = theirs[i];
        for (const side of ['before', 'after'] as const) {
          expect(withoutIds(line[side]), `${action} ${side}`).toEqual(withoutIds(owner?.[side]));
          const ids = idsIn(line[side]);
          if (line[side] !== null) {
            expect(ids, `${action} ${side}: Acme alone`).toEqual([sub('Acme')]);
            expect(idsIn(owner?.[side]), `${action} ${side}: a subset of the Owner's`).toEqual(expect.arrayContaining(ids as string[]));
          }
        }
      }
    }
    const staffLine = linesOf(await rest('Kim').call('activity-log.list', { recordId: staff.id }), staff.id, 'announcements.create');
    expect(staffLine.length, 'the staff announcement is logged for Kim').toBe(1);
    expect(idsIn(staffLine[0]?.after), 'naming none stays null').toBeNull();
    const birch = await rest('Kim').call('activity-log.list', { recordId: birchOnly.id });
    expect(status(birch), why(birch)).toBeLessThan(500);
    expect(said(birch)).not.toContain(sub('Birch'));
    for (const line of linesOf(birch, birchOnly.id, 'announcements.create')) expect(idsIn(line.after), 'no id added').toEqual([]);
  });

  it("a whole-Account key reads every id in the log; a key naming Acme reads no Birch id (the Account's own log is outside its reach: not found or no line)", async () => {
    const a = await make('Acme and Birch: the key reads the log.', usersOf('Acme', 'Birch'));
    const whole = await keyOf(rest(OWNER), { rights: KEY_RIGHTS }, 'whole Account log');
    const acme = await keyOf(rest(OWNER), { rights: KEY_RIGHTS, subAccountIds: [sub('Acme')] }, 'Acme log');
    for (const input of [{ recordId: a.id }, { action: 'announcements.create' }]) {
      if (input.recordId !== undefined) {
        const all = await atAccount(whole).call('activity-log.list', input);
        const allLines = linesOf(all, a.id, 'announcements.create');
        expect(allLines.length, `whole ${JSON.stringify(input)}: ${why(all)}`).toBe(1);
        expect(idsIn(allLines[0]?.after), `whole ${JSON.stringify(input)}`).toEqual([sub('Acme'), sub('Birch')]);
      }
      const some = await atAccount(acme).call('activity-log.list', input);
      expect(status(some), `Acme key ${JSON.stringify(input)}: ${why(some)}`).toBeLessThan(500);
      for (const line of linesOf(some, a.id, 'announcements.create')) expect(idsIn(line.after), `Acme key ${JSON.stringify(input)}`).toEqual([sub('Acme')]);
      expect(said(some), `Acme key ${JSON.stringify(input)}`).not.toContain(sub('Birch'));
    }
  });

  it('a whole-Account key with manage-settings can read the Account Activity log', async () => {
    const a = await make('Acme and Birch: the whole key reads the whole log.', usersOf('Acme', 'Birch'));
    const acme = await keyOf(rest(OWNER), { rights: KEY_RIGHTS, subAccountIds: [sub('Acme')] }, 'Acme whole log');
    const inAcme = await h.app(acme, { subAccount: 'Acme' }).driver('rest').call('activity-log.list', {});
    expect(code(inAcme), `control, the Acme key in Acme: ${why(inAcme)}`).toBe('ok');
    const whole = await keyOf(rest(OWNER), { rights: KEY_RIGHTS }, 'whole Account whole log');
    const all = await atAccount(whole).call('activity-log.list', { action: 'announcements.create' });
    expect(code(all), why(all)).toBe('ok');
    expect(idsIn(linesOf(all, a.id, 'announcements.create')[0]?.after)).toEqual([sub('Acme'), sub('Birch')]);
  });

  it("the Owner's assistant under a Grant naming Acme and Birch reads no Cedar id of a Birch and Cedar announcement's line (the Account's own log is outside its Grant: not found); under a whole-Account Grant it reads both", async () => {
    const a = await make('Birch and Cedar: the assistant reads the log.', usersOf('Birch', 'Cedar'));
    const some = await connect(OWNER, { subAccountIds: [sub('Acme'), sub('Birch')], access: 'full' });
    for (const input of [{ recordId: a.id }, { action: 'announcements.create' }, { action: 'announcements.create', wholeAccount: true }]) {
      const read = await some('actions_run_read', { action: 'activity-log.list', input });
      expect(read.code, `${JSON.stringify(input)}: ${read.message}`).not.toMatch(/^http 5/);
      expect(JSON.stringify(read), `${JSON.stringify(input)}: no Cedar id`).not.toContain(sub('Cedar'));
    }
    const whole = await connect(OWNER, { accountScope: true, access: 'full' });
    const all = await whole('actions_run_read', { action: 'activity-log.list', input: { recordId: a.id } });
    expect(all.ok, `${all.code} ${all.message}`).toBe(true);
    expect(JSON.stringify(all.data), 'the whole-Account Grant reads Cedar').toContain(sub('Cedar'));
  });

  it("Lee (Birch and Cedar) and his assistant under a whole-Account Grant read an Acme and Birch announcement's line with Birch alone", async () => {
    const a = await make('Acme and Birch: Lee reads the log.', usersOf('Acme', 'Birch'));
    await asRole(h, 'Lee', MANAGES, async () => {
      const own = await rest('Lee').call('activity-log.list', { recordId: a.id });
      const lines = linesOf(own, a.id, 'announcements.create');
      expect(lines.length, why(own)).toBe(1);
      expect(idsIn(lines[0]?.after)).toEqual([sub('Birch')]);
      const call = await connect('Lee', { accountScope: true, access: 'full' });
      const read = await call('actions_run_read', { action: 'activity-log.list', input: { action: 'announcements.create' } });
      expect(read.ok, `${read.code} ${read.message}`).toBe(true);
      expect(JSON.stringify(read.data), 'premise: the line is there').toContain(a.id);
      expect(JSON.stringify(read.data), 'no Acme id').not.toContain(sub('Acme'));
    });
  });

  it('an audience Sub-account trashed or handed over to Kestrel: Kim and a key naming it read no departed id, below 500, and the Owner still reads every id', async () => {
    const trashed = ok<{ id: string; name: string }>(await rest(OWNER).call('clients.create', { name: 'Lakeside Bakery', timeZone: 'America/Chicago' }), 'a client to trash');
    const handed = ok<{ id: string }>(await rest(OWNER).call('clients.create', { name: 'Northgate Dental', timeZone: 'America/Chicago' }), 'a client to hand over');
    const a = ok<Announcement>(
      await rest(OWNER).call('announcements.create', { body: 'Acme and two more: the new loyalty scheme.', audience: { accountStaff: false, subAccountUsers: true, subAccountIds: [sub('Acme'), trashed.id, handed.id], roles: null }, publish: true }),
      'announcing to them',
    );
    const trashedKey = await keyOf(rest(OWNER), { rights: KEY_RIGHTS, subAccountIds: [trashed.id] }, 'trashed client log');
    const handedKey = await keyOf(rest(OWNER), { rights: KEY_RIGHTS, subAccountIds: [handed.id] }, 'handed-over client log');
    ok(await rest(OWNER).call('clients.delete', { id: trashed.id, confirmName: trashed.name }), 'trashing it');
    const offer = ok<{ id: string }>(await rest(OWNER).call('handovers.start', { subAccountId: handed.id, toAccountId: h.world.account('Kestrel').id }), 'offering it to Kestrel');
    ok(await rest(KESTREL).call('handovers.accept', { id: offer.id }), 'Kestrel accepts');
    try {
      const kims = await rest('Kim').call('activity-log.list', { recordId: a.id });
      const kimLines = linesOf(kims, a.id, 'announcements.create');
      expect(kimLines.length, why(kims)).toBe(1);
      expect(idsIn(kimLines[0]?.after), 'Kim: Acme alone').toEqual([sub('Acme')]);
      for (const [what, key, other] of [
        ['the trashed client\'s key', trashedKey, handed.id],
        ['the handed-over client\'s key', handedKey, trashed.id],
      ] as const) {
        const out = await atAccount(key).call('activity-log.list', { recordId: a.id });
        expect(status(out), `${what}: ${why(out)}`).toBeLessThan(500);
        expect(said(out), `${what}: no Acme id`).not.toContain(sub('Acme'));
        expect(said(out), `${what}: not the other departed id`).not.toContain(other);
      }
      const owners = await rest(OWNER).call('activity-log.list', { recordId: a.id });
      const ownerLines = linesOf(owners, a.id, 'announcements.create');
      expect(ownerLines.length, why(owners)).toBe(1);
      expect(idsIn(ownerLines[0]?.after), 'the Owner: every id').toEqual([sub('Acme'), trashed.id, handed.id]);
    } finally {
      ok(await rest(OWNER).call('clients.restore', { id: trashed.id }), 'restoring it');
    }
  });
});
