// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { readFileSync } from 'node:fs';
import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { asRole, bootRecords, ok } from './attack-records.ts';

const OWNER = 'Owner of Harbor';
const KESTREL = 'Owner of Kestrel';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WAIT = 30_000;

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

type RoleRef = { builtIn: 'owner' | 'admin' | 'user' } | { roleId: string };
interface Audience {
  accountStaff: boolean;
  subAccountUsers: boolean;
  subAccountIds: string[] | null;
  roles: RoleRef[] | null;
}
interface Button {
  text: string;
  link: string;
  opens: 'inside' | 'outside';
}
interface Announcement {
  id: string;
  body: string;
  priority: 'critical' | 'warning' | 'general';
  button: Button | null;
  audience: Audience;
  startAt: string | null;
  endAt: string | null;
  frequency: 'once' | 'daily' | 'always';
  status: 'draft' | 'published';
  state: 'draft' | 'scheduled' | 'live' | 'ended';
  version: number;
}
interface Banner {
  id: string;
  body: string;
  priority: string;
  button: Button | null;
  frequency: string;
}
interface Anchor {
  href: string;
}
interface Dismissed {
  id: string;
  again: 'never' | 'next-day' | 'next-page';
  againAt: string | null;
}

const sub = (name: string): string => h.world.subAccount(name).id;
const user = (name: string): string => h.world.user(name).id;
const rest = (who: string, place: string | null = null): Driver => h.as(who, { subAccount: place }).driver('rest');
const owner = (): Driver => rest(OWNER);
const code = (outcome: Outcome): string => (outcome.ok ? 'ok' : outcome.error.code);
const why = (outcome: Outcome): string => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 300)}` : `${outcome.error.code}: ${outcome.error.message}`);
const fieldsOf = (outcome: Outcome): string[] => (outcome.ok ? [] : (outcome.error.fields ?? []).map((f) => f.path));
const iso = (ms: number): string => new Date(ms).toISOString();

const EVERYONE: Audience = { accountStaff: true, subAccountUsers: true, subAccountIds: null, roles: null };
const STAFF: Audience = { accountStaff: true, subAccountUsers: false, subAccountIds: null, roles: null };
const usersOf = (...names: string[]): Audience => ({ accountStaff: false, subAccountUsers: true, subAccountIds: names.length === 0 ? null : names.map(sub), roles: null });

const MAINTENANCE = 'Scheduled maintenance on Sunday from 02:00 to 03:00 UTC.';

async function make(input: Record<string, unknown> = {}, who = OWNER): Promise<Announcement> {
  return ok<Announcement>(await rest(who).call('announcements.create', { body: MAINTENANCE, audience: EVERYONE, publish: true, ...input }), `${who} adding an announcement`);
}

async function get(id: string): Promise<Announcement | null> {
  const out = await owner().call('announcements.get', { id });
  if (!out.ok && out.error.code === 'not_found') return null;
  return ok<Announcement>(out, 'reading the announcement');
}

async function listed(who = OWNER): Promise<string[]> {
  return ok<{ announcements: Announcement[] }>(await rest(who).call('announcements.list', {}), `${who}'s announcements`).announcements.map((a) => a.id);
}

async function feed(who: string, place: string | null): Promise<Banner[]> {
  return ok<{ announcements: Banner[] }>(await rest(who, place).call('announcements.feed', {}), `${who}'s feed in ${place ?? 'the agency view'}`).announcements;
}

async function sees(who: string, place: string | null, id: string): Promise<boolean> {
  return (await feed(who, place)).some((b) => b.id === id);
}

async function reads(d: Driver, id: string): Promise<boolean> {
  const out = await d.call('announcements.feed', {});
  return out.ok && (out.data as { announcements: Banner[] }).announcements.some((b) => b.id === id);
}

const dismiss = (who: string, place: string | null, id: string): Promise<Outcome> => rest(who, place).call('announcements.dismiss', { id });
const undo = (entryId: string, who = OWNER, place: string | null = null): Promise<Outcome> => rest(who, place).call('activity-log.undo', { entryId });

function entryOf(outcome: Outcome, what: string): string {
  if (!outcome.ok) throw new Error(`${what}: ${JSON.stringify(outcome.error)}`);
  const id = (outcome.operation as { entryId?: string } | null)?.entryId;
  if (!id) throw new Error(`${what}: no Activity log entry`);
  return id;
}

async function setRole(who: string, place: string | null, role: RoleRef): Promise<void> {
  ok(await rest(OWNER, place).call('users.role.set', { userId: user(who), role }), `${who}'s Role in ${place ?? 'the Account'}`);
}

async function ownerIn(subAccountId: string, who = OWNER): Promise<Driver> {
  return (await h.signedIn(h.world.user(who).email, { subAccountId })).driver('rest');
}

describe('a draft, publishing and the schedule', () => {
  it("a draft shows in no feed and cannot be dismissed; published it shows to Harbor's staff in the agency view and to every Sub-account's Users in theirs; unpublished it is gone again", async () => {
    const a = await make({ publish: false });
    expect([a.status, a.state]).toEqual(['draft', 'draft']);
    const readers: [string, string | null][] = [
      [OWNER, null],
      ['Sam', null],
      ['Acme User', 'Acme'],
      ['Birch Admin', 'Birch'],
      ['Lee', 'Cedar'],
    ];
    for (const [who, place] of readers) expect(await sees(who, place, a.id), `${who} in ${place ?? 'the agency view'} reads a draft`).toBe(false);
    expect(code(await dismiss('Acme User', 'Acme', a.id)), 'dismissing a draft').toBe('not_found');

    const published = ok<Announcement>(await owner().call('announcements.publish', { id: a.id }), 'publishing');
    expect([published.status, published.state]).toEqual(['published', 'live']);
    for (const [who, place] of readers) expect(await sees(who, place, a.id), `${who} in ${place ?? 'the agency view'}`).toBe(true);
    expect(await reads(rest('Acme User', null), a.id), 'a Sub-account User at Account scope holds no Account Role').toBe(false);

    ok(await owner().call('announcements.unpublish', { id: a.id }), 'unpublishing');
    for (const [who, place] of readers) expect(await sees(who, place, a.id), `${who} after unpublishing`).toBe(false);
  });

  it('one that starts later shows only once the clock passes its start, and is gone (and not dismissable) once it passes its end', async () => {
    const now = h.clock.now();
    const a = await make({ audience: usersOf('Acme'), startAt: iso(now + 2 * HOUR), endAt: iso(now + 5 * HOUR) });
    expect(a.state).toBe('scheduled');
    expect(await sees('Acme User', 'Acme', a.id), 'before its start').toBe(false);
    expect(code(await dismiss('Acme User', 'Acme', a.id)), 'dismissing before its start').toBe('not_found');
    await h.clock.advance(2 * HOUR + MINUTE);
    expect((await get(a.id))?.state).toBe('live');
    expect(await sees('Acme User', 'Acme', a.id), 'after its start').toBe(true);
    await h.clock.advance(3 * HOUR);
    expect((await get(a.id))?.state).toBe('ended');
    expect(await sees('Acme User', 'Acme', a.id), 'after its end').toBe(false);
    expect(code(await dismiss('Acme User', 'Acme', a.id)), 'dismissing after its end').toBe('not_found');
  });

  it('a schedule that cannot show is refused at endAt: a past end when published, an end at or before the start; a draft may keep a past end but is not published with it', async () => {
    const now = h.clock.now();
    expect(fieldsOf(await owner().call('announcements.create', { body: MAINTENANCE, audience: EVERYONE, endAt: iso(now - HOUR), publish: true })), 'published with a past end').toContain('endAt');
    expect(fieldsOf(await owner().call('announcements.create', { body: MAINTENANCE, audience: EVERYONE, startAt: iso(now + 3 * HOUR), endAt: iso(now + 2 * HOUR) })), 'an end before the start').toContain(
      'endAt',
    );
    expect(fieldsOf(await owner().call('announcements.create', { body: MAINTENANCE, audience: EVERYONE, startAt: iso(now + 3 * HOUR), endAt: iso(now + 3 * HOUR) })), 'an end at the start').toContain('endAt');

    const draft = await make({ publish: false, endAt: iso(now - HOUR) });
    expect(fieldsOf(await owner().call('announcements.publish', { id: draft.id })), 'publishing a draft whose end passed').toContain('endAt');
    expect((await get(draft.id))?.status).toBe('draft');

    const live = await make({ endAt: iso(now + HOUR) });
    expect(fieldsOf(await owner().call('announcements.update', { id: live.id, endAt: iso(now - MINUTE) })), 'moving a live end into the past').toContain('endAt');
    expect(fieldsOf(await owner().call('announcements.update', { id: live.id, startAt: iso(now + 2 * HOUR) })), 'moving the start past the end').toContain('endAt');
    expect((await get(live.id))?.endAt).toBe(live.endAt);
  });

  it('after its end has passed, a correction that leaves the end alone is taken, and a new end ahead shows it again', async () => {
    const now = h.clock.now();
    const a = await make({ endAt: iso(now + HOUR) });
    await h.clock.advance(HOUR + MINUTE);
    expect((await get(a.id))?.state).toBe('ended');
    const fixed = await owner().call('announcements.update', { id: a.id, body: 'Scheduled maintenance on Sunday from 02:00 to 04:00 UTC.' });
    expect(code(fixed), why(fixed)).toBe('ok');
    ok(await owner().call('announcements.update', { id: a.id, endAt: iso(h.clock.now() + HOUR) }), 'a new end ahead');
    expect(await sees(OWNER, null, a.id), 'it shows again').toBe(true);
  });

  it('after its end has passed, the same correction sent with the end as it was (as an agent re-sending every field does) is refused at endAt: update checks the end whenever endAt is sent, not when it changes (announcements.ts:394)', async () => {
    const now = h.clock.now();
    const a = await make({ endAt: iso(now + HOUR) });
    await h.clock.advance(HOUR + MINUTE);
    const fixed = await owner().call('announcements.update', { id: a.id, body: 'Scheduled maintenance on Sunday from 02:00 to 04:00 UTC.', endAt: a.endAt });
    expect(code(fixed), why(fixed)).toBe('ok');
  });
});

describe('changes while live', () => {
  it('an edit shows on the next read, and a narrower audience or Role takes it from those it leaves out at once', async () => {
    const a = await make({ audience: EVERYONE });
    ok(await owner().call('announcements.update', { id: a.id, body: 'Maintenance moved to Monday 02:00 UTC.', priority: 'critical' }), 'editing it');
    const banner = (await feed('Acme User', 'Acme')).find((b) => b.id === a.id);
    expect([banner?.body, banner?.priority]).toEqual(['Maintenance moved to Monday 02:00 UTC.', 'critical']);

    ok(await owner().call('announcements.update', { id: a.id, audience: usersOf('Birch') }), 'Birch alone');
    expect(await sees('Acme User', 'Acme', a.id), 'Acme User').toBe(false);
    expect(await sees('Sam', 'Acme', a.id), 'Sam in Acme').toBe(false);
    expect(await sees(OWNER, null, a.id), 'the Owner in the agency view').toBe(false);
    expect(await sees('Birch User', 'Birch', a.id), 'Birch User').toBe(true);

    ok(await owner().call('announcements.update', { id: a.id, audience: { ...usersOf('Birch'), roles: [{ builtIn: 'admin' }] } }), "Birch's Admins alone");
    expect(await sees('Birch User', 'Birch', a.id), 'Birch User').toBe(false);
    expect(await sees('Birch Admin', 'Birch', a.id), 'Birch Admin').toBe(true);
  });

  it('unpublishing and publishing again, and an edit, keep those who dismissed it dismissed, and the others see it again', async () => {
    const a = await make({ audience: usersOf('Acme', 'Birch') });
    ok(await dismiss('Acme User', 'Acme', a.id), 'Acme User dismisses it');
    ok(await owner().call('announcements.unpublish', { id: a.id }), 'unpublishing');
    ok(await owner().call('announcements.publish', { id: a.id }), 'publishing again');
    expect(await sees('Acme User', 'Acme', a.id), 'Acme User, who dismissed it').toBe(false);
    expect(await sees('Acme Admin', 'Acme', a.id), 'Acme Admin').toBe(true);
    expect(await sees('Birch User', 'Birch', a.id), 'Birch User').toBe(true);
    ok(await owner().call('announcements.update', { id: a.id, body: 'Maintenance is now on Monday.' }), 'editing it');
    expect(await sees('Acme User', 'Acme', a.id), 'Acme User after the edit').toBe(false);
  });
});

describe('delete and undo', () => {
  it('deleting takes it from every feed, the list and get, refuses every change, and undoing the delete brings it back live', async () => {
    const a = await make({ audience: EVERYONE });
    const deleted = await owner().call('announcements.delete', { id: a.id });
    ok(deleted, 'deleting');
    expect(await get(a.id)).toBeNull();
    expect(await listed()).not.toContain(a.id);
    expect(await sees(OWNER, null, a.id)).toBe(false);
    expect(await sees('Acme User', 'Acme', a.id)).toBe(false);
    expect(code(await dismiss('Acme User', 'Acme', a.id))).toBe('not_found');
    for (const [tool, input] of [
      ['announcements.update', { id: a.id, body: 'Back again' }],
      ['announcements.publish', { id: a.id }],
      ['announcements.unpublish', { id: a.id }],
      ['announcements.delete', { id: a.id }],
    ] as const) {
      expect(code(await owner().call(tool, input)), tool).toBe('not_found');
    }
    ok(await undo(entryOf(deleted, 'the delete')), 'undoing the delete');
    expect((await get(a.id))?.state).toBe('live');
    expect(await sees('Acme User', 'Acme', a.id)).toBe(true);
  });

  it('undoing create, update, publish and unpublish each puts the announcement back as it was', async () => {
    const made = await owner().call('announcements.create', { body: MAINTENANCE, audience: EVERYONE, publish: true });
    const id = ok<Announcement>(made, 'adding').id;
    ok(await undo(entryOf(made, 'the create')), 'undoing the create');
    expect(await get(id)).toBeNull();
    expect(await sees(OWNER, null, id)).toBe(false);
    expect(await sees('Acme User', 'Acme', id)).toBe(false);

    const a = await make({ publish: false, body: 'The office is closed on Friday.' });
    const changed = await owner().call('announcements.update', { id: a.id, body: 'The office is closed on Friday and Monday.', priority: 'warning', button: { text: 'Opening hours', link: '/settings' } });
    ok(await undo(entryOf(changed, 'the update')), 'undoing the update');
    const back = await get(a.id);
    expect([back?.body, back?.priority, back?.button]).toEqual(['The office is closed on Friday.', 'general', null]);

    const published = await owner().call('announcements.publish', { id: a.id });
    ok(await undo(entryOf(published, 'the publish')), 'undoing the publish');
    expect((await get(a.id))?.status).toBe('draft');
    expect(await sees(OWNER, null, a.id)).toBe(false);

    ok(await owner().call('announcements.publish', { id: a.id }), 'publishing again');
    const unpublished = await owner().call('announcements.unpublish', { id: a.id });
    ok(await undo(entryOf(unpublished, 'the unpublish')), 'undoing the unpublish');
    expect((await get(a.id))?.status).toBe('published');
    expect(await sees(OWNER, null, a.id)).toBe(true);
  });
});

describe('frequency and dismissing', () => {
  it('once: dismissed for that User alone and for good, through two days; dismissing again changes nothing', async () => {
    const a = await make({ audience: usersOf('Acme'), frequency: 'once' });
    const first = ok<Dismissed>(await dismiss('Acme User', 'Acme', a.id), 'dismissing');
    expect(first).toEqual({ id: a.id, again: 'never', againAt: null });
    expect(await sees('Acme User', 'Acme', a.id)).toBe(false);
    expect(await sees('Acme Admin', 'Acme', a.id), 'another User').toBe(true);
    await h.clock.advance(2 * DAY);
    expect(await sees('Acme User', 'Acme', a.id), 'two days on').toBe(false);
    expect(code(await dismiss('Acme User', 'Acme', a.id)), 'dismissing again').toBe('ok');
  });

  it('daily: hidden for 24 hours from the dismissal, then shown again and dismissed again', async () => {
    const a = await make({ audience: usersOf('Acme'), frequency: 'daily' });
    const before = h.clock.now();
    const first = ok<Dismissed>(await dismiss('Acme User', 'Acme', a.id), 'dismissing');
    expect(first.again).toBe('next-day');
    const againAt = Date.parse(first.againAt ?? '');
    expect(againAt - before).toBeGreaterThanOrEqual(DAY);
    expect(againAt - before).toBeLessThan(DAY + MINUTE);
    expect(await sees('Acme User', 'Acme', a.id)).toBe(false);
    await h.clock.advance(DAY - 10 * MINUTE);
    expect(await sees('Acme User', 'Acme', a.id), 'ten minutes before the day is up').toBe(false);
    await h.clock.advance(20 * MINUTE);
    expect(await sees('Acme User', 'Acme', a.id), 'ten minutes after').toBe(true);
    const second = ok<Dismissed>(await dismiss('Acme User', 'Acme', a.id), 'dismissing again');
    expect(Date.parse(second.againAt ?? '')).toBeGreaterThan(againAt);
    expect(await sees('Acme User', 'Acme', a.id)).toBe(false);
  });

  it('always: Dismiss keeps nothing and writes no Activity log entry; the next read shows it again', async () => {
    const a = await make({ audience: usersOf('Acme'), frequency: 'always' });
    const out = await dismiss('Acme User', 'Acme', a.id);
    expect(ok<Dismissed>(out, 'dismissing')).toEqual({ id: a.id, again: 'next-page', againAt: null });
    expect(out.ok && (out.operation as { entryId?: string } | null)?.entryId).toBeFalsy();
    expect(await sees('Acme User', 'Acme', a.id)).toBe(true);
  });

  it('six dismissals at once by one User all stand, and the same one dismissed five times at once stands once', async () => {
    const made: Announcement[] = [];
    for (let i = 0; i < 6; i++) made.push(await make({ audience: usersOf('Acme'), frequency: i % 2 === 0 ? 'once' : 'daily', body: `Holiday hours, week ${i + 1}: we close at 15:00.` }));
    const outs = await Promise.all(made.map((a) => dismiss('Acme User', 'Acme', a.id)));
    outs.forEach((o, i) => expect(code(o), `dismissal ${i + 1}: ${why(o)}`).toBe('ok'));
    const left = (await feed('Acme User', 'Acme')).map((b) => b.id);
    for (const a of made) expect(left, a.body).not.toContain(a.id);

    const one = await make({ audience: usersOf('Acme'), body: 'New: send invoices from Conversations.' });
    const five = await Promise.all(Array.from({ length: 5 }, () => dismiss('Acme User', 'Acme', one.id)));
    five.forEach((o, i) => expect(code(o), `dismissal ${i + 1}: ${why(o)}`).toBe('ok'));
    expect(await sees('Acme User', 'Acme', one.id)).toBe(false);
  });

  it("dismissing what does not show to you where you are is not found: a draft, an ended one, the staff's, Birch's, the Admins', Kestrel's and an id that names nothing", async () => {
    const now = h.clock.now();
    const draft = await make({ publish: false, audience: usersOf('Acme') });
    const ended = await make({ audience: usersOf('Acme'), endAt: iso(now + MINUTE) });
    const staff = await make({ audience: STAFF });
    const birch = await make({ audience: usersOf('Birch') });
    const admins = await make({ audience: { ...usersOf('Acme'), roles: [{ builtIn: 'admin' }] } });
    const kestrels = await make({ audience: EVERYONE, body: 'Kestrel is moving offices on 1 December.' }, KESTREL);
    await h.clock.advance(2 * MINUTE);
    for (const [what, id] of [
      ['a draft', draft.id],
      ['an ended one', ended.id],
      ["the staff's", staff.id],
      ["Birch's", birch.id],
      ["the Admins'", admins.id],
      ["Kestrel's", kestrels.id],
      ['an id that names nothing', newId()],
    ] as const) {
      const out = await dismiss('Acme User', 'Acme', id);
      expect(code(out), `${what}: ${why(out)}`).toBe('not_found');
    }
    expect(code(await dismiss('Sam', 'Acme', staff.id)), "Sam dismissing the staff's from Acme").toBe('not_found');
    expect(code(await dismiss('Sam', null, birch.id)), "Sam dismissing Birch's from the agency view").toBe('not_found');
  });
});

describe('undoing a dismissal', () => {
  it('an Acme User undoes their own dismissal in Acme and sees the banner again', async () => {
    const a = await make({ audience: usersOf('Acme'), body: 'Our phone lines close early on Christmas Eve.' });
    const dismissed = await dismiss('Acme User', 'Acme', a.id);
    const out = await undo(entryOf(dismissed, 'the dismissal'), 'Acme User', 'Acme');
    expect(code(out), why(out)).toBe('ok');
    expect(await sees('Acme User', 'Acme', a.id)).toBe(true);
  });

  it('Sam, a plain User, cannot undo his own dismissal in the agency view: undo of an Account-level object asks settings manage-settings even for the User\'s own announcement-dismissals (store.ts:384)', async () => {
    const a = await make({ audience: STAFF, body: 'Team meeting moved to Thursday at 10:00.' });
    const dismissed = await dismiss('Sam', null, a.id);
    const out = await undo(entryOf(dismissed, 'the dismissal'), 'Sam', null);
    expect(code(out), why(out)).toBe('ok');
    expect(await sees('Sam', null, a.id)).toBe(true);
  });

  it("Harbor's Owner cannot undo Sam's dismissal: refused, not a server error, and Sam stays dismissed", async () => {
    const a = await make({ audience: STAFF, body: 'Payroll runs a day early this month.' });
    const dismissed = await dismiss('Sam', null, a.id);
    const out = await undo(entryOf(dismissed, 'the dismissal'));
    expect(out.ok, why(out)).toBe(false);
    expect(out.ok ? 200 : out.status, why(out)).toBeLessThan(500);
    expect(await sees('Sam', null, a.id)).toBe(false);
  });
});

describe('Roles', () => {
  it('an Account Role picks staff in the agency view and those holding it inside a Sub-account; built-in Roles pick by the Role held where the reader stands', async () => {
    const frontDesk = ok<{ id: string }>(await owner().call('roles.create', { name: 'Front desk', rights: { contacts: ['view', 'edit'], settings: ['view'] } }), 'the Front desk Role').id;
    try {
      await setRole('Sam', null, { roleId: frontDesk });
      await setRole('Acme User', 'Acme', { roleId: frontDesk });
      const staffDesk = await make({ audience: { ...STAFF, roles: [{ roleId: frontDesk }] }, body: 'Front desk: new check-in steps from Monday.' });
      const usersDesk = await make({ audience: { ...usersOf(), roles: [{ roleId: frontDesk }] }, body: 'Front desk: the waiting room opens at 08:30.' });
      expect(await sees('Sam', null, staffDesk.id), 'Sam, on Front desk').toBe(true);
      expect(await sees('Kim', null, staffDesk.id), 'Kim, a User').toBe(false);
      expect(await sees(OWNER, null, staffDesk.id), 'the Owner').toBe(false);
      expect(await sees('Acme User', 'Acme', usersDesk.id), 'Acme User, on Front desk in Acme').toBe(true);
      expect(await sees('Acme Admin', 'Acme', usersDesk.id), 'Acme Admin').toBe(false);
      expect(await sees('Sam', 'Acme', usersDesk.id), "Sam's Account Role in Acme").toBe(true);
      expect(await sees('Birch User', 'Birch', usersDesk.id), 'Birch User').toBe(false);

      const admins = await make({ audience: { ...usersOf(), roles: [{ builtIn: 'admin' }] }, body: 'Admins: review your billing details by Friday.' });
      expect(await sees('Acme Admin', 'Acme', admins.id), 'Acme Admin').toBe(true);
      expect(await sees('Admin of Harbor', 'Acme', admins.id), "Harbor's Admin in Acme").toBe(true);
      expect(await sees('Acme User', 'Acme', admins.id), 'Acme User').toBe(false);
      expect(await sees(OWNER, 'Acme', admins.id), "Harbor's Owner in Acme").toBe(false);
    } finally {
      await setRole('Sam', null, { builtIn: 'user' });
      await setRole('Acme User', 'Acme', { builtIn: 'user' });
    }
  });

  it("a Sub-account's own Role can be named and picks those holding it there; a Role of Kestrel's or one that names nothing is refused at audience.roles", async () => {
    const reception = ok<{ id: string }>(await rest(OWNER, 'Acme').call('roles.create', { name: 'Reception', rights: { contacts: ['view'], settings: ['view'] } }), "Acme's Reception Role").id;
    try {
      await setRole('Acme User', 'Acme', { roleId: reception });
      const made = await owner().call('announcements.create', { body: 'Reception: please confirm tomorrow’s bookings by 17:00.', audience: { ...usersOf('Acme'), roles: [{ roleId: reception }] }, publish: true });
      expect(code(made), why(made)).toBe('ok');
      const id = ok<Announcement>(made, 'for Reception').id;
      expect(await sees('Acme User', 'Acme', id), 'Acme User, on Reception').toBe(true);
      expect(await sees('Acme Admin', 'Acme', id), 'Acme Admin').toBe(false);
    } finally {
      await setRole('Acme User', 'Acme', { builtIn: 'user' });
    }
    const coordinator = ok<{ id: string }>(await rest(KESTREL).call('roles.create', { name: 'Coordinator', rights: { contacts: ['view'] } }), "Kestrel's Coordinator Role").id;
    for (const [what, roleId] of [
      ["Kestrel's Role", coordinator],
      ['an id that names nothing', newId()],
    ] as const) {
      const out = await owner().call('announcements.create', { body: MAINTENANCE, audience: { ...EVERYONE, roles: [{ roleId }] } });
      expect(fieldsOf(out), `${what}: ${why(out)}`).toContain('audience.roles.0');
    }
  });

  it('a User on a Role with no Settings right is shown a banner (the feed is callerOwn) but announcements.dismiss refuses them for lacking settings view (announcements.ts:502), and the banner swallows the refusal so it returns on the next page', async () => {
    const a = await make({ audience: STAFF, body: 'The new booking page goes live on Monday.' });
    await asRole(h, 'Sam', { rights: { contacts: ['view', 'edit'] } }, async () => {
      expect(await sees('Sam', null, a.id), 'Sam is shown it').toBe(true);
      const out = await dismiss('Sam', null, a.id);
      expect(code(out), why(out)).toBe('ok');
      expect(await sees('Sam', null, a.id)).toBe(false);
    });
  });
});

describe('the trash, restore and handover', () => {
  it('a Sub-account in the trash cannot be named; restored, its Users see what was named for it again', async () => {
    const client = ok<{ id: string; name: string }>(await owner().call('clients.create', { name: 'Lakeside Bakery', timeZone: 'America/Chicago' }), 'a new client');
    const a = await make({ audience: { ...usersOf('Acme'), subAccountIds: [sub('Acme'), client.id] }, body: 'Lakeside Bakery: new card reader arrives Tuesday.' });
    expect(await reads(await ownerIn(client.id), a.id), 'shown in the new client').toBe(true);
    ok(await owner().call('clients.delete', { id: client.id, confirmName: client.name }), 'trashing it');
    try {
      const named = await owner().call('announcements.create', { body: MAINTENANCE, audience: { ...usersOf(), subAccountIds: [client.id] } });
      expect(fieldsOf(named), why(named)).toContain('audience.subAccountIds.0');
      ok(await owner().call('announcements.update', { id: a.id, body: 'Lakeside Bakery: new card reader arrives Wednesday.' }), 'a change of text leaves the audience alone');
      expect(await sees('Acme User', 'Acme', a.id), 'Acme still').toBe(true);
    } finally {
      ok(await owner().call('clients.restore', { id: client.id }), 'restoring it');
    }
    expect(await reads(await ownerIn(client.id), a.id), 'shown in it again').toBe(true);
  });

  it("a Sub-account handed over to Kestrel reads Kestrel's announcements there and never Harbor's, and Harbor can no longer name it", async () => {
    const client = ok<{ id: string }>(await owner().call('clients.create', { name: 'Northgate Optics', timeZone: 'America/Chicago' }), 'a new client');
    const everyone = await make({ audience: EVERYONE, body: 'Harbor Digital: new reporting dashboards are live.' });
    const named = await make({ audience: { ...usersOf(), subAccountIds: [client.id] }, body: 'Northgate Optics: your website review is booked.' });
    expect(await reads(await ownerIn(client.id), named.id), 'shown there while Harbor holds it').toBe(true);
    const offer = ok<{ id: string }>(await owner().call('handovers.start', { subAccountId: client.id, toAccountId: h.world.account('Kestrel').id }), 'offering it to Kestrel');
    ok(await rest(KESTREL).call('handovers.accept', { id: offer.id }), 'Kestrel accepts');
    const kestrels = await make({ audience: usersOf(), body: 'Welcome to Kestrel: your new account manager will call this week.' }, KESTREL);
    const there = ok<{ announcements: Banner[] }>(await (await ownerIn(client.id, KESTREL)).call('announcements.feed', {}), "Kestrel's Owner there").announcements.map((b) => b.id);
    expect(there).toContain(kestrels.id);
    expect(there).not.toContain(everyone.id);
    expect(there).not.toContain(named.id);
    const again = await owner().call('announcements.create', { body: MAINTENANCE, audience: { ...usersOf(), subAccountIds: [client.id] } });
    expect(fieldsOf(again), why(again)).toContain('audience.subAccountIds.0');
  });
});

describe('staff who reach some Sub-accounts', () => {
  const MANAGES = { rights: { settings: ['view', 'manage-settings'] as const } };

  it('Kim, reaching Acme alone, names only Acme: every Sub-account or Birch is refused (Birch as an id that names nothing), Acme and the staff alone are taken, and she widens none of hers', async () => {
    await asRole(h, 'Kim', MANAGES, async () => {
      const kim = rest('Kim');
      const every = await kim.call('announcements.create', { body: MAINTENANCE, audience: EVERYONE });
      expect(code(every), why(every)).toBe('forbidden');
      const birch = await kim.call('announcements.create', { body: MAINTENANCE, audience: usersOf('Birch') });
      const nothing = await kim.call('announcements.create', { body: MAINTENANCE, audience: { ...usersOf(), subAccountIds: [newId()] } });
      expect(code(birch), why(birch)).not.toBe('ok');
      expect(why(birch), 'Birch answers as an id that names nothing').toBe(why(nothing));
      expect(code(await kim.call('announcements.create', { body: MAINTENANCE, audience: usersOf('Acme', 'Birch') }))).not.toBe('ok');
      const acme = ok<Announcement>(await kim.call('announcements.create', { body: 'Acme team: new opening hours from Monday.', audience: usersOf('Acme'), publish: true }), 'for Acme');
      ok(await kim.call('announcements.create', { body: 'Staff: timesheets are due on Friday.', audience: STAFF }), 'for the staff');
      expect(code(await kim.call('announcements.update', { id: acme.id, audience: usersOf('Acme', 'Birch') })), 'widening hers to Birch').not.toBe('ok');
      expect(code(await kim.call('announcements.update', { id: acme.id, audience: usersOf() })), 'widening hers to every Sub-account').not.toBe('ok');
      expect(await sees('Birch User', 'Birch', acme.id)).toBe(false);
    });
  });

  it("Kim changes none of the Owner's announcements that show beyond Acme: update, publish, unpublish and delete are refused and each stays as it was", async () => {
    const wide = await make({ audience: EVERYONE, body: 'Harbor Digital closes at 14:00 on Friday.' });
    const both = await make({ publish: false, audience: usersOf('Acme', 'Birch'), body: 'Acme and Birch: shared training on Wednesday.' });
    await asRole(h, 'Kim', MANAGES, async () => {
      for (const [tool, input] of [
        ['announcements.update', { id: wide.id, body: 'Harbor Digital is closed all week.' }],
        ['announcements.unpublish', { id: wide.id }],
        ['announcements.delete', { id: wide.id }],
        ['announcements.publish', { id: both.id }],
        ['announcements.update', { id: both.id, audience: usersOf('Acme') }],
      ] as const) {
        const out = await rest('Kim').call(tool, input);
        expect(code(out), `${tool}: ${why(out)}`).toBe('forbidden');
      }
    });
    const w = await get(wide.id);
    expect([w?.body, w?.status]).toEqual(['Harbor Digital closes at 14:00 on Friday.', 'published']);
    expect((await get(both.id))?.status).toBe('draft');
  });

  it("Kim's undo of the Owner's unpublish, delete and edit of announcements that show beyond Acme is refused, and Birch's Users see none of it", async () => {
    const wide = await make({ audience: EVERYONE, body: 'Harbor Digital: price changes from January.' });
    const unpublished = await owner().call('announcements.unpublish', { id: wide.id });
    const gone = await make({ audience: usersOf('Birch'), body: 'Birch: your contract renewal is due.' });
    const deleted = await owner().call('announcements.delete', { id: gone.id });
    const edited = await make({ audience: EVERYONE, body: 'Office party on the 12th.' });
    const changed = await owner().call('announcements.update', { id: edited.id, body: 'Office party on the 19th.' });
    await asRole(h, 'Kim', MANAGES, async () => {
      for (const [what, entry] of [
        ['the unpublish', entryOf(unpublished, 'the unpublish')],
        ['the delete', entryOf(deleted, 'the delete')],
        ['the edit', entryOf(changed, 'the edit')],
      ] as const) {
        const out = await undo(entry, 'Kim', null);
        expect(code(out), `${what}: ${why(out)}`).not.toBe('ok');
      }
    });
    expect((await get(wide.id))?.status).toBe('draft');
    expect(await sees('Birch User', 'Birch', wide.id)).toBe(false);
    expect(await get(gone.id)).toBeNull();
    expect(await sees('Birch User', 'Birch', gone.id)).toBe(false);
    expect((await get(edited.id))?.body).toBe('Office party on the 19th.');
  });
});

describe('who manages them, and other Accounts', () => {
  it('a Sub-account session is refused every managing tool, for the Owner, Acme Owner and Acme Admin alike, and nothing changes', async () => {
    const a = await make({ publish: false, audience: usersOf('Acme'), body: 'Acme: the car park is closed on Saturday.' });
    for (const who of [OWNER, 'Acme Owner', 'Acme Admin']) {
      const d = rest(who, 'Acme');
      for (const [tool, input] of [
        ['announcements.list', {}],
        ['announcements.get', { id: a.id }],
        ['announcements.create', { body: 'Made inside Acme.', audience: usersOf('Acme'), publish: true }],
        ['announcements.update', { id: a.id, body: 'Changed inside Acme.' }],
        ['announcements.publish', { id: a.id }],
        ['announcements.unpublish', { id: a.id }],
        ['announcements.delete', { id: a.id }],
      ] as const) {
        const out = await d.call(tool, input);
        expect(out.ok, `${who} in Acme: ${tool}: ${why(out)}`).toBe(false);
      }
    }
    const after = await get(a.id);
    expect([after?.status, after?.body]).toEqual(['draft', 'Acme: the car park is closed on Saturday.']);
    const found = ok<{ announcements: Announcement[] }>(await owner().call('announcements.list', { search: 'inside Acme' }), 'searching');
    expect(found.announcements).toEqual([]);
  });

  it("Kestrel never reaches Harbor's: its list and feeds leave it out, every tool on its id is not found, and Harbor's people never read Kestrel's", async () => {
    const a = await make({ audience: EVERYONE, body: 'Harbor Digital: new client portal next week.' });
    const k = rest(KESTREL);
    expect(await listed(KESTREL)).not.toContain(a.id);
    for (const tool of ['announcements.get', 'announcements.publish', 'announcements.unpublish', 'announcements.delete'] as const) {
      expect(code(await k.call(tool, { id: a.id })), tool).toBe('not_found');
    }
    expect(code(await k.call('announcements.update', { id: a.id, body: 'Kestrel was here.' }))).toBe('not_found');
    expect(code(await dismiss(KESTREL, null, a.id)), "Kestrel's Owner dismissing it").toBe('not_found');
    expect(code(await dismiss('Kestrel User', 'Kestrel', a.id)), 'Kestrel User dismissing it').toBe('not_found');
    expect(await sees(KESTREL, null, a.id)).toBe(false);
    expect(await sees('Kestrel User', 'Kestrel', a.id)).toBe(false);
    expect((await get(a.id))?.body).toBe('Harbor Digital: new client portal next week.');

    const theirs = await make({ audience: EVERYONE, body: 'Kestrel: our offices move on 1 December.' }, KESTREL);
    expect(await sees(OWNER, null, theirs.id)).toBe(false);
    expect(await sees('Acme User', 'Acme', theirs.id)).toBe(false);
    expect(code(await owner().call('announcements.get', { id: theirs.id }))).toBe('not_found');
  });

  it("Sam's session in Birch, which he does not reach, reads nothing meant for Birch and dismisses nothing there", async () => {
    const a = await make({ audience: usersOf('Birch'), body: 'Birch: the new menu launches on Friday.' });
    expect(await reads(rest('Sam', 'Birch'), a.id)).toBe(false);
    expect((await dismiss('Sam', 'Birch', a.id)).ok).toBe(false);
  });

  it('a single business (Juniper) adds none; Sam, a plain User, lists them but adds, publishes and deletes none', async () => {
    const juniper = await rest('Owner of Juniper').call('announcements.create', { body: MAINTENANCE, audience: STAFF });
    expect(juniper.ok, why(juniper)).toBe(false);
    const a = await make({ publish: false, audience: STAFF, body: 'Quarterly review on the 3rd.' });
    expect(await listed('Sam')).toContain(a.id);
    for (const [tool, input] of [
      ['announcements.create', { body: MAINTENANCE, audience: STAFF }],
      ['announcements.publish', { id: a.id }],
      ['announcements.delete', { id: a.id }],
    ] as const) {
      expect(code(await rest('Sam').call(tool, input)), tool).toBe('forbidden');
    }
  });
});

describe('agents and keys', () => {
  it("the Owner's connected assistant adds and publishes one over MCP; Sam's is refused; an agent reads no feed and dismisses nothing (they are a person's)", async () => {
    const agent = h.assistant(OWNER, { subAccount: null }).driver('mcp');
    const made = await agent.call('announcements.create', { body: 'Reminder: client reports go out on the 1st.', audience: STAFF, publish: true });
    expect(code(made), why(made)).toBe('ok');
    const id = made.ok ? (made.data as { id: string }).id : newId();
    expect(await sees(OWNER, null, id)).toBe(true);
    const sams = await h.assistant('Sam', { subAccount: null }).driver('mcp').call('announcements.create', { body: MAINTENANCE, audience: STAFF });
    expect(sams.ok, why(sams)).toBe(false);
    expect((await agent.call('announcements.feed', {})).ok, 'an agent reading a feed').toBe(false);
    expect((await agent.call('announcements.dismiss', { id })).ok, 'an agent dismissing').toBe(false);
  });

  it('a key reads no feed and dismisses nothing', async () => {
    const a = await make({ audience: STAFF, body: 'The holiday rota is on the shared drive.' });
    const made = ok<{ key: { id: string }; secret: string }>(await owner().call('keys.create', { name: 'Harbor reporting', kind: 'master' }), "Harbor's master key");
    const key = h.app({ id: made.key.id, secret: made.secret }, { subAccount: null, brand: 'Harbor Digital' }).driver('rest');
    expect((await key.call('announcements.feed', {})).ok).toBe(false);
    expect((await key.call('announcements.dismiss', { id: a.id })).ok).toBe(false);
  });

  it("the Owner's master key reaches every Sub-account, yet announcements.create for every Sub-account refuses it as reaching only some: reachesWholeAccount answers false with no acting User (access.ts:80, announcements.ts:185)", async () => {
    const made = ok<{ key: { id: string }; secret: string }>(await owner().call('keys.create', { name: 'Harbor operations', kind: 'master' }), "Harbor's master key");
    const key = h.app({ id: made.key.id, secret: made.secret }, { subAccount: null, brand: 'Harbor Digital' }).driver('rest');
    const out = await key.call('announcements.create', { body: 'Planned maintenance tonight from 23:00 UTC.', audience: EVERYONE, publish: true });
    expect(code(out), why(out)).toBe('ok');
  });
});

describe('the button and the text', () => {
  const REFUSED = [
    '//evil.example/login',
    '///evil.example',
    '/\\evil.example',
    '\\\\evil.example',
    '\\/evil.example',
    'javascript:alert(document.cookie)',
    'JaVaScRiPt:alert(1)',
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    'blob:https://evil.example/5f1c',
    'http://evil.example',
    'ftp://evil.example',
    'mailto:help@evil.example',
    'https://user:pass@evil.example',
    'https://user@evil.example',
    'https://evil.example/a b',
    'https:\\\\evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    '/\r/evil.example',
    '/\u0000/evil.example',
    '/\u007f/evil.example',
    '/ /evil.example',
    '/ /evil.example',
    '/　evil.example',
    '／／evil.example',
    '%2F%2Fevil.example',
    'evil.example',
    'contacts',
  ];

  it('only an address in the app (one leading /) or an https address with no name or password is kept: every other link is refused at button.link, on create and on update', async () => {
    const taken: string[] = [];
    for (const link of REFUSED) {
      const out = await owner().call('announcements.create', { body: MAINTENANCE, audience: STAFF, button: { text: 'Read more', link } });
      if (!fieldsOf(out).includes('button.link')) taken.push(`${JSON.stringify(link)}: ${why(out)}`);
    }
    expect(taken).toEqual([]);
    const a = await make({ publish: false, audience: STAFF });
    for (const link of ['//evil.example', 'javascript:alert(1)', 'https://user:pass@evil.example', '/\\evil.example']) {
      const out = await owner().call('announcements.update', { id: a.id, button: { text: 'Read more', link } });
      expect(fieldsOf(out), `update to ${JSON.stringify(link)}: ${why(out)}`).toContain('button.link');
    }
    expect((await get(a.id))?.button).toBeNull();
    const inside = await make({ publish: false, audience: STAFF, button: { text: 'Open contacts', link: '  /contacts  ' } });
    expect(inside.button).toEqual({ text: 'Open contacts', link: '/contacts', opens: 'inside' });
    const outside = await make({ publish: false, audience: STAFF, button: { text: 'Status page', link: 'https://status.harbordigital.example/maintenance' } });
    expect(outside.button).toEqual({ text: 'Status page', link: 'https://status.harbordigital.example/maintenance', opens: 'outside' });
  });

  it('the text is plain, at most 150 characters after trimming, and kept exactly as written, markup and all', async () => {
    const text150 = 'Our support line is closed on Friday for staff training. Urgent issues: email the on-call team and we will reply within the hour. Thanks for waiting!!';
    expect(text150.length).toBe(150);
    expect((await make({ publish: false, body: text150 })).body).toBe(text150);
    expect((await make({ publish: false, body: `   ${text150}   ` })).body, 'trimmed').toBe(text150);
    expect(fieldsOf(await owner().call('announcements.create', { body: `${text150}!`, audience: STAFF })), '151 characters').toContain('body');
    expect(fieldsOf(await owner().call('announcements.create', { body: '    ', audience: STAFF })), 'blank').toContain('body');
    expect(fieldsOf(await owner().call('announcements.update', { id: (await make({ publish: false })).id, body: `${text150}!` })), '151 on update').toContain('body');
    const markup = '<b>Closed</b> on Friday <img src=x onerror="alert(1)"> &amp; Monday';
    expect((await get((await make({ publish: false, body: markup })).id))?.body).toBe(markup);
  });

  it('in the browser: markup shows as written in the banner (agency view and Acme), the Settings list and the preview, and nothing runs; the button opens inside the place it shows in', async () => {
    const body = '<img src=x onerror="window.__announced=1"><b>Office closed</b> Friday & Monday';
    const a = await make({ body, audience: EVERYONE, button: { text: '<i>Hours</i>', link: '/contacts' } });
    const browser = await h.browser();
    for (const [who, place] of [
      [OWNER, null],
      ['Acme User', 'Acme'],
    ] as const) {
      const page = await browser.page({ as: who, subAccount: place });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(place === null ? '/agency' : browser.path('Acme', 'contacts'));
      const banner = page.locator(`[data-announcement="${a.id}"]`);
      await banner.waitFor({ state: 'visible', timeout: WAIT });
      expect(await banner.innerText(), `${who}'s banner`).toContain(body);
      expect(await banner.innerText(), `${who}'s button`).toContain('<i>Hours</i>');
      expect(await banner.locator('img, b, i').count(), `markup made into elements for ${who}`).toBe(0);
      expect(await page.evaluate(() => (globalThis as unknown as { __announced?: number }).__announced), 'the onerror ran').toBeUndefined();
      const href = await banner.getByTestId('announcement-button').getAttribute('href');
      expect(href, `${who}'s button`).toBe(place === null ? '/contacts' : `/s/${sub('Acme')}/contacts`);
    }
    const page = await browser.page({ as: OWNER, subAccount: null });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/agency/settings/announcements');
    const row = page.locator(`[data-announcement-row="${a.id}"]`);
    await row.waitFor({ state: 'visible', timeout: WAIT });
    expect(await row.innerText()).toContain(body);
    expect(await row.locator('img, b').count(), 'markup in the list').toBe(0);
    await page.getByTestId(`announcement-edit-${a.id}`).click();
    const preview = page.getByTestId('announcement-preview');
    await preview.waitFor({ state: 'visible', timeout: WAIT });
    expect(await preview.innerText()).toContain(body);
    expect(await preview.locator('img, b, i').count(), 'markup in the preview').toBe(0);
    expect(await page.evaluate(() => (globalThis as unknown as { __announced?: number }).__announced)).toBeUndefined();
  });

  it('in the browser: an address in the app that looks like another host (%2F%2F, fullwidth slashes, invisible characters) stays on the app when clicked, and Dismiss keeps a once banner away after a reload', async () => {
    const tricky = ['/%2F%2Fevil.example', '/／／evil.example', '/\u0085/evil.example', '/​/evil.example', '/%5Cevil.example'];
    const kept: Announcement[] = [];
    for (const [i, link] of tricky.entries()) {
      const out = await owner().call('announcements.create', { body: `Help centre article ${i + 1} is updated.`, audience: STAFF, publish: true, button: { text: 'Read it', link } });
      if (out.ok) kept.push(out.data as Announcement);
      else expect(fieldsOf(out), `${JSON.stringify(link)}: ${why(out)}`).toContain('button.link');
    }
    const browser = await h.browser();
    const page = await browser.page({ as: OWNER, subAccount: null });
    await page.setViewportSize({ width: 1440, height: 900 });
    const offsite: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('evil.example') && !r.url().startsWith(browser.origin)) offsite.push(r.url());
    });
    for (const a of kept) {
      expect(a.button?.opens, a.button?.link).toBe('inside');
      await page.goto('/agency');
      const button = page.locator(`[data-announcement="${a.id}"]`).getByTestId('announcement-button');
      await button.waitFor({ state: 'visible', timeout: WAIT });
      const resolved = await button.evaluate((el: Anchor) => el.href);
      expect(new URL(resolved).origin, `${JSON.stringify(a.button?.link)} resolves to ${resolved}`).toBe(browser.origin);
      await button.click();
      await page.waitForTimeout(500);
      expect(new URL(page.url()).origin, `${JSON.stringify(a.button?.link)} opened ${page.url()}`).toBe(browser.origin);
    }
    expect(offsite).toEqual([]);

    const once = await make({ audience: usersOf('Acme'), frequency: 'once', body: 'Acme: please update your payment details.' });
    const acme = await browser.page({ as: 'Acme User', subAccount: 'Acme' });
    await acme.setViewportSize({ width: 1440, height: 900 });
    await acme.goto(browser.path('Acme', 'contacts'));
    const banner = acme.locator(`[data-announcement="${once.id}"]`);
    await banner.waitFor({ state: 'visible', timeout: WAIT });
    const answered = acme.waitForResponse((r) => r.url().includes('/api/announcements/dismiss'), { timeout: WAIT });
    await banner.getByTestId('announcement-dismiss').click();
    expect((await answered).status()).toBe(200);
    await banner.waitFor({ state: 'detached', timeout: WAIT });
    await acme.reload();
    await acme.locator('main').first().waitFor({ state: 'visible', timeout: WAIT });
    await acme.waitForTimeout(1_500);
    expect(await acme.locator(`[data-announcement="${once.id}"]`).count(), 'after a reload').toBe(0);
    expect(await sees('Acme User', 'Acme', once.id)).toBe(false);
  });
});

describe('platform announcement and setting writers', () => {
  it("keeps the historical announcement migration intact and grants the agency search switch only the setting writer", async () => {
    const dir = new URL('../../packages/modules/platform/migrations/', import.meta.url);
    const writersBefore = readFileSync(new URL('0051_menu_assignments.sql', dir), 'utf8');
    const writersIn = (sql: string) => [...sql.matchAll(/\('([a-z-]+)', ARRAY\[([^\]]*)\]\)/g)].map((m) => ({ kind: m[1] ?? '', tools: [...(m[2] ?? '').matchAll(/'([^']+)'/g)].map((t) => t[1] ?? '') }));
    const pairs = writersIn(writersBefore);
    const announcementTools = ['announcements.create', 'announcements.update', 'announcements.publish', 'announcements.unpublish', 'announcements.delete'];
    expect(writersIn(readFileSync(new URL('0052_announcements.sql', dir), 'utf8'))).toEqual([...pairs, { kind: 'announcement', tools: announcementTools }]);
    expect(pairs.length, "0051's writers").toBeGreaterThan(20);
    for (const { kind, tools } of pairs) {
      const { rows } = await h.pools.admin.query<{ w: string[] }>('SELECT public.platform_object_writers($1) AS w', [kind]);
      expect(rows[0]?.w, kind).toEqual(kind === 'setting' ? [...tools, 'settings.gemini-search.set'] : kind === 'sign-in' ? [...tools, 'users.owner.invite'] : tools);
    }
    const { rows: announced } = await h.pools.admin.query<{ w: string[] }>("SELECT public.platform_object_writers('announcement') AS w");
    expect(announced[0]?.w).toEqual(announcementTools);

    const kindsIn = (text: string): string[] => [...(/p_kind NOT IN \(([^)]*)\)/.exec(text)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1] ?? '');
    const before = kindsIn(readFileSync(new URL('0050_menu_layouts_and_pins.sql', dir), 'utf8'));
    expect(before.length, "0050's User kinds").toBeGreaterThan(3);
    const { rows: def } = await h.pools.admin.query<{ d: string }>("SELECT pg_get_functiondef('public.platform_user_object_put(uuid,text,uuid,jsonb,boolean,boolean)'::regprocedure) AS d");
    expect(kindsIn(def[0]?.d ?? '').sort()).toEqual([...before, 'announcement-dismissals'].sort());
  });
});
