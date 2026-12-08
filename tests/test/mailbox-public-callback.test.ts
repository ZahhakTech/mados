// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, expect, it } from 'vitest';
import { boot, type Harness } from '../src/index.ts';
import { userId } from './attack-calendars.ts';
import { ok, OWNER, rest } from './attack-account.ts';

let h: Harness;
beforeAll(async () => { h = await boot(); }, 120_000);
afterAll(async () => { await h?.close(); });

it('the public callback in the Gmail consent link serves the signed-in user and completes a local mailbox connection', async () => {
  const owner = rest(h, OWNER, 'Acme');
  const { url } = ok<{ url: string }>(await owner.call('mailboxes.sign-in-link', { provider: 'gmail' }), 'open the mailbox connection');
  const consent = new URL(url);
  const state = consent.searchParams.get('state');
  const redirect = consent.searchParams.get('redirect_uri');
  if (!state || !redirect) throw new Error('Expected a callback and sign-in state in the consent link');
  const callback = new URL(redirect);
  expect(callback.hostname).toBe('hooks.harness.example');
  expect(callback.pathname).toBe('/mailboxes/callback/gmail');
  const address = 'office@cedar-workshop.example';
  const code = h.fakes.gmail.consent(address);
  callback.searchParams.set('state', state);
  callback.searchParams.set('code', code);
  const response = await h.api.fetch(new Request(callback));
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/html');
  expect((await response.text()).includes('Connected at the network')).toBe(true);
  ok(await owner.call('mailboxes.connect', { provider: 'gmail', credentials: { code, state } }), 'finish the connection');
  const { mailboxes } = ok<{ mailboxes: { address: string; status: string }[] }>(await owner.call('mailboxes.list', {}), 'reopen the mailbox list');
  expect(mailboxes.filter(box => box.address === address).map(box => box.status)).toEqual(['connected']);
}, 120_000);

it('keeps Gmail separate from scheduling and retires the old combined approval', async () => {
  const owner = rest(h, OWNER, 'Acme');
  const { url } = ok<{ url: string }>(await owner.call('mailboxes.sign-in-link', { provider: 'gmail' }), 'get Gmail approval');
  const approval = new URL(url);
  expect(approval.searchParams.get('scope')?.split(' ').sort()).toEqual(['gmail.readonly', 'gmail.send'].map(s => 'https://www.googleapis.com/auth/' + s));
  expect(approval.searchParams.get('include_granted_scopes')).not.toBe('true');
  const retired = ok<{ available: boolean }>(await owner.call('mailboxes.sign-in-link', { provider: 'gmail', googleWorkspace: true }), 'old combined link');
  expect(retired.available).toBe(false);
});

it('connects Calendar and Meet with one scheduling approval and preserves both connections on retry', async () => {
  const owner = rest(h, OWNER, 'Acme');
  const connect = async (allowMeet: boolean) => {
    const { url } = ok<{ url: string }>(await owner.call('calendars.connections.approval', { provider: 'google', kind: 'calendar' }), 'open scheduling approval');
    const approval = new URL(url);
    const requested = approval.searchParams.get('scope')!.split(' ');
    expect(requested.sort()).toEqual(['openid', ...['calendar.calendarlist.readonly', 'calendar.events', 'meetings.space.created'].map(s => 'https://www.googleapis.com/auth/' + s)].sort());
    if (!allowMeet) approval.searchParams.set('scope', requested.filter(s => !s.endsWith('meetings.space.created')).join(' '));
    const { code, state } = await h.fakes.calendarApis.google.approve(approval.href, userId(h, OWNER));
    ok(await owner.call('calendars.connections.connect', { provider: 'google', kind: 'calendar', code, state }), 'connect scheduling');
    const { connections } = ok<{ connections: { provider: string; id: string }[] }>(await owner.call('calendars.connections.list', {}), 'list connections');
    return connections.filter(c => ['google', 'google-meet'].includes(c.provider)).sort((a, b) => a.provider.localeCompare(b.provider));
  };
  expect((await connect(false)).map(c => c.provider)).toEqual(['google']);
  const both = await connect(true);
  expect(both.map(c => c.provider)).toEqual(['google', 'google-meet']);
  const kept = (connections: { provider: string; id: string }[]) => connections.map(c => ({ ...c, lastSyncedAt: undefined }));
  expect(kept(await connect(true))).toEqual(kept(both));
});
