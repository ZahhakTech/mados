// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it, vi } from 'vitest';
import { createPlatform, type OwnProviderService } from '@mados/platform-module';
import { createOwnEmailProviders, type AwsTransport } from '@mados/email';
import { ownEmailCredentials } from '@mados/api/own-email';
import { boot, defaultTools } from '../src/index.ts';
import { startHarnessDispatcher } from '../src/dispatch.ts';
import { fund, readySender, statusOf } from './attack-email.ts';
import { ok, rest } from './attack-phone.ts';

const DAY = 86_400_000;
const BAD = 'The synthetic provider rejected its account credentials.';
const KEYS = { apiKey: 'sample-mailgun-secret' };
interface Provider { id: string; status: string; checkedAt: string; problem: string | null }
interface Attention { id: string; subAccountId: string; about: { kind: string; id: string }; fix: { tool: string; input: { id: string }; url: string }; detail: string }

async function fixture() {
  let available = true;
  const observations: { kind: string; provider: string; available: boolean }[] = [];
  const verify = vi.fn<OwnProviderService['verify']>((kind, provider) => {
    observations.push({ kind, provider, available });
    return Promise.resolve(available ? { ok: true, numbers: kind === 'phone' ? ['+12025550112'] : [] } : { ok: false, reason: BAD });
  });
  const h = await boot({ engine: true, dispatch: false, tools: deps => {
    const own = createPlatform({ pools: deps.pools, db: deps.db, now: deps.now, sendEmail: () => Promise.resolve(), ownProviders: { verify } })
      .tools.filter(tool => tool.name.startsWith('own-providers.'));
    return [...defaultTools(deps).filter(tool => !tool.name.startsWith('own-providers.')), ...own];
  } });
  const engine = h.engine;
  if (!engine) throw new Error('expected the engine to be running');
  return { h, engine, verify, observations, healthy: (next: boolean) => { available = next; } };
}

async function setup() {
  const f = await fixture();
  const { h } = f;
  try {
    const from = await readySender(h);
    await fund(h);
    const admin = rest(h, 'Acme Admin');
    const saved = ok<{ id: string }>(await admin.call('own-providers.connect', {
      kind: 'email', provider: 'mailgun', keys: KEYS, domainIds: [from.domain.id], accepted: { wordingVersion: 'own-email-provider-v1' },
    }), 'connect the synthetic Mailgun account');
    const state = async () => {
      const lists = ok<{ providers: Provider[] }>(await admin.call('own-providers.list', { includeDisconnected: true }), 'read provider status');
      const found = lists.providers.find(p => p.id === saved.id);
      if (!found) throw new Error('the provider record went missing');
      return found;
    };
    const attention = async (subAccount = 'Acme') => {
      const who = subAccount === 'Acme' ? admin : rest(h, 'Owner of Harbor', subAccount);
      const { items } = ok<{ items: Attention[] }>(await who.call('needs-attention.list', {}), 'read Needs attention');
      return items.filter(item => item.about?.kind === 'own-provider' && item.about.id === saved.id);
    };
    return { ...f, from: from.address, state, attention, admin, saved };
  } catch (error) {
    await h.close();
    throw error;
  }
}

it('checks daily, shows a failing connection and its fix only where connected, recovers and cancels on disconnect', async () => {
  const s = await setup();
  try {
    await s.engine.settle();
    expect(s.verify).toHaveBeenCalledTimes(1);
    expect((await s.state()).status).toBe('healthy');
    expect(await s.attention()).toEqual([]);
    s.healthy(false);
    await s.engine.advance(DAY - 60_000);
    expect(s.verify).toHaveBeenCalledTimes(1);
    await s.engine.advance(61_000);
    const failed = await s.state();
    expect(failed.status).toBe('failing');
    expect(failed.problem).toContain(BAD);
    expect(s.verify).toHaveBeenCalledTimes(2);
    expect(await s.attention()).toMatchObject([{
      subAccountId: s.h.world.subAccount('Acme').id, about: { id: s.saved.id },
      fix: { tool: 'own-providers.check', input: { id: s.saved.id } },
    }]);
    expect((await s.attention())[0]?.fix.url).toContain('settings/own-providers');
    expect(await s.attention('Birch')).toEqual([]);

    s.healthy(true);
    await s.engine.advance(DAY + 1_000);
    const recovered = await s.state();
    expect(recovered).toMatchObject({ status: 'healthy', problem: null });
    expect(Date.parse(recovered.checkedAt)).toBeGreaterThan(Date.parse(failed.checkedAt));
    expect(s.verify).toHaveBeenCalledTimes(3);
    expect(await s.attention()).toEqual([]);
    await s.engine.advance(DAY + 1_000);
    expect(Date.parse((await s.state()).checkedAt)).toBeGreaterThan(Date.parse(recovered.checkedAt));
    expect(s.verify).toHaveBeenCalledTimes(4);
    ok(await s.admin.call('own-providers.disconnect', { id: s.saved.id }), 'disconnect the provider');
    await s.engine.advance(3 * DAY);
    expect((await s.state()).status).toBe('disconnected');
    expect(s.verify).toHaveBeenCalledTimes(4);
    expect(await s.attention()).toEqual([]);
  } finally { await s.h.close(); }
}, 180_000);

it('keeps a recipient refusal local to its email and promptly verifies a provider authentication refusal', async () => {
  const s = await setup();
  try {
    let http = 400;
    const outgoing = vi.fn<AwsTransport>(call => {
      if (!call.mayWrite?.()) return Promise.resolve({ kind: 'not_written' });
      const body = JSON.stringify({ message: http === 400 ? 'Invalid recipient' : 'Unauthorized' });
      return Promise.resolve({ kind: 'answered', answer: { status: http, headers: {}, body } });
    });
    const h = s.h;
    const { providers } = createOwnEmailProviders({ credentials: ownEmailCredentials(h.pools.migrator, h.db), transport: outgoing, lookup: () => Promise.resolve(null) });
    const worker = startHarnessDispatcher({
      system: h.pools.migrator, database: h.db, registry: h.registry, permissions: h.workerParts.permissions,
      operations: h.workerParts.operations, fakes: h.fakes, now: () => h.clock.now(), providers,
      ...(h.workerParts.reservations ? { reservations: h.workerParts.reservations } : {}),
      onError: (source, error) => { throw new Error(source, { cause: error }); },
    });
    try {
      const send = async (to: string) => {
        const email = ok<{ id: string }>(await s.admin.call('email.send', { from: s.from, to, subject: 'Receipt', text: 'Your order is ready.', purpose: 'informational:receipts' }), 'queue the synthetic email');
        await worker.settle();
        await s.engine.settle();
        return statusOf(h, email.id);
      };
      expect(await send('first@example.com')).toBe('failed');
      expect(outgoing).toHaveBeenCalledTimes(1);
      expect(s.verify).toHaveBeenCalledTimes(1);
      expect((await s.state()).status).toBe('healthy');
      expect(await s.attention()).toEqual([]);
      http = 401;
      s.healthy(false);
      expect(await send('second@example.com')).toBe('failed');
      expect(outgoing).toHaveBeenCalledTimes(2);
      expect((await s.state()).status).toBe('failing');
      expect(await s.attention()).toHaveLength(1);
    } finally { await worker.stop(); }
  } finally { await s.h.close(); }
}, 180_000);

it('updates the imported phone Channel when its scheduled carrier check fails and recovers', async () => {
  const s = await setup();
  try {
    const number = '+12025550112';
    const own = ok<{ id: string; numbers: string[] }>(await s.admin.call('own-providers.connect', {
      kind: 'phone', provider: 'twilio', keys: { accountSid: 'local-carrier-account', authToken: 'sample-local-key' },
      accepted: { wordingVersion: 'own-phone-provider-v1' },
    }), 'connect the fake carrier');
    expect(own.numbers).toEqual([number]);
    const channels = async () => ok<{ channelAccounts: { id: string; address: string; status: string }[] }>(
      await s.admin.call('channel-accounts.list', { channel: 'sms' }), 'list the connected texting Channels').channelAccounts;
    const imported = (await channels()).find(channel => channel.address === number);
    expect(imported).toMatchObject({ status: 'healthy' });
    s.healthy(false);
    await s.engine.advance(DAY + 1_000);
    expect(await channels()).toContainEqual(expect.objectContaining({ id: imported?.id, status: 'failing' }));
    s.healthy(true);
    await s.engine.advance(DAY + 1_000);
    expect(await channels()).toContainEqual(expect.objectContaining({ id: imported?.id, status: 'healthy' }));
  } finally { await s.h.close(); }
}, 180_000);

it('updates a provider connected at whole Account scope after the first day', async () => {
  const s = await fixture();
  try {
    const owner = rest(s.h, 'Owner of Harbor', null);
    const account = ok<{ id: string }>(await owner.call('own-providers.connect', {
      kind: 'email', provider: 'sendgrid', keys: { apiKey: 'sample-account-sendgrid' }, accepted: { wordingVersion: 'own-email-provider-v1' },
    }), 'connect a provider at whole Account scope');
    s.healthy(false);
    await s.engine.advance(DAY + 1_000);
    expect(ok<{ providers: Provider[] }>(await owner.call('own-providers.list', {}), 'read the Account connection').providers)
      .toContainEqual(expect.objectContaining({ id: account.id, status: 'failing' }));
    expect(s.h.unexpectedErrors).toEqual([]);
    expect(s.observations).toEqual([{ kind: 'email', provider: 'sendgrid', available: true }, { kind: 'email', provider: 'sendgrid', available: false }]);
  } finally { await s.h.close(); }
}, 180_000);

it('keeps the observed health with a business that moves to a new Account', async () => {
  const s = await fixture();
  try {
    const h = s.h;
    const sub = h.world.subAccount('Birch').id;
    const oldAccount = h.world.account('Harbor').id;
    const newAccount = h.world.account('Juniper').id;
    const source = rest(h, 'Owner of Harbor', 'Birch');
    const own = ok<{ id: string }>(await source.call('own-providers.connect', {
      kind: 'email', provider: 'sendgrid', keys: { apiKey: 'sample-moved-account' }, accepted: { wordingVersion: 'own-email-provider-v1' },
    }), 'connect Birch’s synthetic email provider');
    ok(await source.call('own-providers.check', { id: own.id }), 'check the provider before the handover');
    const observation = () => h.pools.admin.query<{ account_id: string; sub_account_id: string; checked_at: Date }>(
      'SELECT account_id,sub_account_id,checked_at FROM platform_own_provider_observations WHERE provider_id=$1', [own.id]);
    const first = (await observation()).rows[0];
    expect(first).toMatchObject({ account_id: oldAccount, sub_account_id: sub });
    await h.pools.admin.query("UPDATE accounts SET kind = 'agency' WHERE id = $1", [newAccount]);
    const offered = ok<{ id: string }>(await rest(h, 'Owner of Harbor', null).call('handovers.start', { subAccountId: sub, toAccountId: newAccount }), 'offer Birch to its new Account');
    ok(await rest(h, 'Owner of Juniper', null).call('handovers.accept', { id: offered.id }), 'accept Birch at its new Account');
    expect((await observation()).rows).toEqual([{ account_id: newAccount, sub_account_id: sub, checked_at: first?.checked_at }]);
    const moved = h.as('Owner of Juniper', { subAccount: 'Birch', brand: 'Juniper' }).driver('rest');
    const list = async () => ok<{ providers: Provider[] }>(await moved.call('own-providers.list', {}), 'list Birch’s provider on its new account').providers;
    expect(await list()).toContainEqual(expect.objectContaining({ id: own.id, status: 'healthy' }));
    s.healthy(false);
    await s.engine.advance(DAY + 1_000);
    expect(await list()).toContainEqual(expect.objectContaining({ id: own.id, status: 'failing' }));
    expect((await observation()).rows[0]?.account_id).toBe(newAccount);
  } finally { await s.h.close(); }
}, 180_000);
