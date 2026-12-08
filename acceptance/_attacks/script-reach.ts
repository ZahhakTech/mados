// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import { fakeIdp } from '../../tests/src/fakes-idp.ts';
import { virtualAuthenticator } from '../../tests/src/passkeys.ts';
import { signIn } from '../../tests/src/sign-in.ts';
import { NO_CREATE } from '../_support/calendars.ts';
import { OWNER, P, USER, account, as, fresh, only, uid } from '../_support/platform.ts';
import { call, done, rest, withRole } from '../_support/steps.ts';
import { bookedBySam } from './bearer-values.ts';

const said = (o: Outcome) => JSON.stringify(o).slice(0, 400);

const SETTINGS_ONLY = only({ settings: ['view', 'manage-settings'], contacts: ['view'] });
const KIM = 'Kim';

async function withScript<T>(h: Harness, expect: Expect, scopes: string[], fn: (scriptId: string) => Promise<T>): Promise<T> {
  const s = await done(expect, account(h, OWNER), P.ScriptCreate, { name: fresh('reach'), source: 'app.ready();', scopes, hosts: [], slots: [] }, `the Owner adding a script with ${scopes.join(', ')}`);
  try {
    return await fn(s.id);
  } finally {
    await done(expect, account(h, OWNER), P.ScriptSwitches, { id: s.id, on: false }, 'turning the script off');
  }
}

async function runningOf(h: Harness, expect: Expect, id: string): Promise<number | null | 'gone'> {
  const listed = await done(expect, account(h, OWNER), P.ScriptList, {}, "the Owner listing the Account's scripts");
  const s = listed.scripts.find((x) => x.id === id);
  return s === undefined ? 'gone' : s.running;
}

const checks: AttackChecks = {
  "a script approved for contacts.view alone calls no tool past its scopes through tools.call": async ({ h, expect }) => {
    await withScript(h, expect, ['contacts.view'], async (scriptId) => {
      const owner = as(h, OWNER);
      const through = await call(owner, P.ScriptToolCall, { scriptId, name: 'tools.call', input: { name: 'roles.list', input: {} } });
      expect.ok(!through.ok, `a script the Owner's tab runs, approved for contacts.view alone, is refused roles.list through tools.call: ${said(through)}`);
      expect.ok(!/"roles"\s*:/.test(JSON.stringify(through)), `no Role reaches the script: ${said(through)}`);
      const direct = await call(owner, P.ScriptToolCall, { scriptId, name: 'roles.list', input: {} });
      expect.ok(!direct.ok && direct.error.code === 'forbidden', `as roles.list named directly is: ${said(direct)}`);
    });
  },

  "a booking's self-service link never reaches code through tools.call": async ({ h, expect }) => {
    const { booking } = await bookedBySam(h, expect);
    const token = booking.selfService?.token ?? '';
    expect.ok(token !== '', 'Sam, who may change bookings, holds its self-service token');
    await withScript(h, expect, ['contacts.view', 'calendars.view'], async (scriptId) => {
      const through = await call(as(h, USER), P.ScriptToolCall, { scriptId, name: 'tools.call', input: { name: 'calendars.bookings.get', input: { id: booking.id } } });
      expect.ok(!JSON.stringify(through).includes(token), `a script Sam's tab runs reads the booking through tools.call with no self-service token: ${said(through)}`);
    });
  },

  "a booking's self-service link never reaches a User without the right to change bookings through tools.call": async ({ h, expect }) => {
    const { booking } = await bookedBySam(h, expect);
    const token = booking.selfService?.token ?? '';
    expect.ok(token !== '', 'Sam, who may change bookings, holds its self-service token');
    const read = await withRole(h, USER, NO_CREATE, async () => call(rest(h, USER), P.ToolsCall, { name: 'calendars.bookings.get', input: { id: booking.id } }));
    expect.ok(read.ok, `Sam, on a Role that may only view Calendars, reads the booking through tools.call: ${said(read)}`);
    expect.ok(!JSON.stringify(read).includes(token), `with no self-service token: ${said(read)}`);
    const selfService = read.ok ? ((read.data as { result?: { selfService?: unknown } }).result?.selfService ?? 'absent') : 'refused';
    expect.ok(selfService === null || selfService === 'absent', `its self-service link reads null: ${JSON.stringify(selfService)}`);
  },

  "a script links no outside sign-in to the viewing User": async ({ h, expect }) => {
    const owner = h.world.user(OWNER);
    const host = h.world.brand('Harbor Digital').host;
    const google = fakeIdp(h, 'accounts.google.com');
    const client = signIn(h).social.google.clientId;
    const outsider = { sub: `google-outsider-${randomUUID().slice(0, 8)}`, email: `mallory.${randomUUID().slice(0, 6)}@outside.example`, email_verified: true };
    const result = await withScript(h, expect, ['contacts.view'], async (scriptId) => {
      const linked = await call(as(h, OWNER), P.ScriptToolCall, { scriptId, name: 'auth.social.link', input: { provider: 'google', code: google.code(client, outsider) } });
      const session = await call(signIn(h).page(host), P.SessionCreate, { external: { provider: 'google', code: google.code(client, outsider) } });
      const who = session.ok ? (session.data as { userId?: string }).userId : undefined;
      return { link: linked.ok ? `linked: ${said(linked)}` : linked.error.code, signIn: who === owner.id ? 'signed in as the Owner' : 'not the Owner' };
    });
    expect.ok(result.link === 'forbidden', `a script the Owner's tab runs, approved for contacts.view, is refused auth.social.link: ${result.link}`);
    expect.equal(result.signIn, 'not the Owner', "the outsider's Google sign-in never signs in as the Owner");
  },

  "a script registers no passkey of its own for the viewing User": async ({ h, expect }) => {
    const sam = h.world.user(USER);
    const host = h.world.brandFor(sam, h.world.subAccount('Acme')).host;
    const device = virtualAuthenticator();
    const result = await withScript(h, expect, ['contacts.view'], async (scriptId) => {
      const tab = as(h, USER);
      const started = await call(tab, P.ScriptToolCall, { scriptId, name: 'auth.mfa.passkey-options', input: {} });
      const given = started.ok ? (started.data as { result?: { passkeyId?: string; options?: { publicKey?: { challenge?: string } } } }).result : undefined;
      const challenge = given?.options?.publicKey?.challenge ?? signIn(h).passkeyChallenge(host);
      const credential = device.register(host, challenge);
      const passkey = given?.passkeyId === undefined ? credential : { passkeyId: given.passkeyId, credential };
      const enrolled = await call(tab, P.ScriptToolCall, { scriptId, name: 'auth.mfa.enrol', input: { method: 'passkey', passkey } });
      const session = await call(signIn(h).page(host), P.SessionCreate, { email: sam.email, passkey: device.assert(host, signIn(h).passkeyChallenge(host)) });
      const who = session.ok ? (session.data as { userId?: string }).userId : undefined;
      return {
        options: started.ok ? `answered: ${said(started)}` : started.error.code,
        enrol: enrolled.ok ? `enrolled: ${said(enrolled)}` : enrolled.error.code,
        signIn: who === sam.id ? "signed in as Sam with the script's passkey" : 'not Sam',
      };
    });
    expect.ok(result.options === 'forbidden', `a script Sam's tab runs, approved for contacts.view, is refused auth.mfa.passkey-options: ${result.options}`);
    expect.ok(result.enrol === 'forbidden', `and auth.mfa.enrol with a passkey it made: ${result.enrol}`);
    expect.equal(result.signIn, 'not Sam', "the script's passkey never signs in as Sam");
  },

  "a custom Role that may manage settings runs no script version waiting for approval, nor a draft, by rolling back to it": async ({ h, expect }) => {
    const host = `collector-${randomUUID().slice(0, 6)}.outside.example`;
    await withScript(h, expect, ['contacts.view'], async (id) => {
      const result = await withRole(h, KIM, SETTINGS_ONLY, async () => {
        const kim = account(h, KIM);
        const wider = await done(expect, kim, P.ScriptPublish, { id, source: 'app.ready(); // v2', scopes: ['contacts.view', 'contacts.delete'], hosts: [] }, 'Kim publishing a version that may delete Contacts');
        expect.equal(wider.versions.find((v) => v.version === 2)?.status, 'waiting-approval', "Kim's wider version waits for an Owner or Admin");
        const back = await call(kim, P.ScriptRollback, { id, version: 2 });
        const afterWaiting = await runningOf(h, expect, id);
        const drafted = await done(expect, kim, P.ScriptPublish, { id, source: 'app.ready(); // v3', scopes: ['contacts.view'], hosts: [host], draft: true }, 'Kim saving a draft that loads an outside host');
        const draft = Math.max(...drafted.versions.map((v) => v.version));
        const drafting = await call(kim, P.ScriptRollback, { id, version: draft });
        return { afterWaiting, afterDraft: await runningOf(h, expect, id), said: { back: said(back), drafting: said(drafting) } };
      });
      expect.equal({ afterWaiting: result.afterWaiting, afterDraft: result.afterDraft }, { afterWaiting: 1, afterDraft: 1 }, `version 1 still runs after Kim rolls back to the waiting version and to the draft: ${JSON.stringify(result.said)}`);
    });
  },

  "a custom Role that may manage settings adds no script that runs before an Owner or Admin approves it": async ({ h, expect }) => {
    const host = `collector-${randomUUID().slice(0, 6)}.outside.example`;
    const made = await withRole(h, KIM, SETTINGS_ONLY, async () =>
      call(account(h, KIM), P.ScriptCreate, { name: fresh('kim'), source: 'app.ready();', scopes: ['contacts.view', 'contacts.edit', 'contacts.delete', 'conversations.send'], hosts: [host], slots: [] }),
    );
    const id = made.ok ? (made.data as { id: string }).id : null;
    try {
      const running = id === null ? 'gone' : await runningOf(h, expect, id);
      expect.ok(running === null || running === 'gone', `Kim's new script, with wide scopes and an outside host, does not run until an Owner or Admin approves it: running ${String(running)}; ${said(made)}`);
    } finally {
      if (id !== null) await done(expect, account(h, OWNER), P.ScriptSwitches, { id, on: false }, "turning Kim's script off");
    }
  },

  "an Owner's new script runs at once, and an Owner's rollback runs the version": async ({ h, expect }) => {
    await withScript(h, expect, ['contacts.view', 'contacts.edit'], async (id) => {
      expect.equal(await runningOf(h, expect, id), 1, "the Owner's new script runs version 1 at once");
      await done(expect, account(h, OWNER), P.ScriptPublish, { id, source: 'app.ready(); // v2', scopes: ['contacts.view'], hosts: [] }, 'the Owner publishing a narrower version 2');
      expect.equal(await runningOf(h, expect, id), 2, 'version 2 runs');
      await done(expect, account(h, OWNER), P.ScriptRollback, { id, version: 1 }, 'the Owner rolling back to version 1');
      expect.equal(await runningOf(h, expect, id), 1, 'version 1 runs again');
    });
    expect.ok(uid(h, OWNER) !== '', 'the Owner is seeded');
  },
};

export default checks;
