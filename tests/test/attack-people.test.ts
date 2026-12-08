// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot();
});
afterAll(async () => {
  await h.close();
});

const acmeAdmin = () => h.as('Acme Admin', { subAccount: 'Acme' }).driver('rest');

it("regression: Acme's Admin sees Kim, Account staff, in Acme's team, but removing, restoring or re-roling her from Acme answers not_found instead of forbidden", async () => {
  const kim = h.world.user('Kim').id;
  const team = await acmeAdmin().call('users.list', { query: 'Kim', limit: 200 });
  expect(team.ok && (team.data as { users: { id: string }[] }).users.some((u) => u.id === kim), JSON.stringify(team)).toBe(true);
  const codes: Record<string, string> = {};
  for (const [tool, input] of [
    ['users.remove', { userId: kim }],
    ['users.restore', { userId: kim }],
    ['users.role.set', { userId: kim, role: { builtIn: 'admin' } }],
  ] as const) {
    const out = await acmeAdmin().call(tool, input);
    codes[tool] = out.ok ? 'ok' : out.error.code;
  }
  expect(codes).toEqual({ 'users.remove': 'forbidden', 'users.restore': 'forbidden', 'users.role.set': 'forbidden' });
  expect((await h.as('Kim', { subAccount: 'Acme' }).driver('rest').call('contacts.list', { limit: 1 })).ok).toBe(true);
});

it('regression: undoing a second invitation of an address with one waiting is refused, instead of putting the first back and taking the second away', async () => {
  const owner = h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');
  const email = 'rowan.ellis@example.com';
  const first = await owner.call('users.invite', { email, role: { builtIn: 'user' } });
  const firstId = first.ok ? (first.data as { id: string }).id : undefined;
  expect(firstId, JSON.stringify(first)).toBeDefined();
  const second = await owner.call('users.invite', { email, role: { builtIn: 'user' } });
  const entryId = second.ok ? second.operation?.entryId : undefined;
  expect(entryId, JSON.stringify(second)).toBeDefined();
  const undone = await owner.call('activity-log.undo', { entryId });
  expect(undone.ok, JSON.stringify(undone)).toBe(true);
  const waiting = await owner.call('users.invitations.list', {});
  const ids = waiting.ok ? (waiting.data as { invitations: { id: string; email: string }[] }).invitations.filter((i) => i.email === email).map((i) => i.id) : [];
  expect(ids, 'only the first invitation waits again').toEqual([firstId]);
});

async function linkIn(email: string, mark: number): Promise<string> {
  for (const end = Date.now() + 15_000; Date.now() < end; await new Promise((done) => setTimeout(done, 100))) {
    const mail = h.fakes.email.sent.slice(mark).filter((m) => m.to.includes(email)).at(-1);
    const url = /https?:\/\/[^\s"'<>]+\/auth\/invitations\/open[^\s"'<>]*/.exec(`${mail?.text ?? ''} ${mail?.html ?? ''}`)?.[0];
    const token = url ? new URL(url.replace(/&amp;/g, '&')).searchParams.get('token') : null;
    if (token) return token;
  }
  throw new Error(`no invitation email reached ${email}`);
}

it("regression: an invitation whose undo is undone comes back with its link: its email's link, refused while it was undone, opens again, and no second email goes", async () => {
  const owner = h.as('Owner of Harbor', { subAccount: 'Acme' }).driver('rest');
  const email = 'jordan.blake@example.com';
  const mark = h.fakes.email.sent.length;
  const invited = await owner.call('users.invite', { email, role: { builtIn: 'user' } });
  const entryId = invited.ok ? invited.operation?.entryId : undefined;
  expect(entryId, JSON.stringify(invited)).toBeDefined();
  const token = await linkIn(email, mark);
  const visitor = h.visitor({ address: '203.0.113.24' }).driver;
  const opens = async (): Promise<boolean | string> => {
    const out = await visitor.call('auth.invitations.open', { token });
    return out.ok ? true : out.error.code === 'not_found' ? false : `${out.error.code}: ${out.error.message}`;
  };
  const first = await opens();
  const undone = await owner.call('activity-log.undo', { entryId });
  const whileUndone = await opens();
  const redone = await owner.call('activity-log.undo', { entryId: undone.ok ? undone.operation?.entryId : undefined });
  const after = await opens();
  await new Promise((done) => setTimeout(done, 2_000));
  const emails = h.fakes.email.sent.slice(mark).filter((m) => m.to.includes(email)).length;
  expect({ first, undone: undone.ok, whileUndone, redone: redone.ok, after, emails }).toEqual({ first: true, undone: true, whileUndone: false, redone: true, after: true, emails: 1 });
});
