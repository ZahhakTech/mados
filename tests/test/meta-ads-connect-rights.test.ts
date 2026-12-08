// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { metaAds } from '@mados/marketing';

const APP = { clientId: '1234567890', clientSecret: 'app-secret' };

interface Key {
  scopes: string[];
  permissions: string[];
  tasks?: string[];
  tasksRefused?: boolean;
}

function graph(key: Key) {
  const writes: string[] = [];
  const account = { id: 'act_555', account_id: '555', name: 'Bayside Dental ads', currency: 'USD', timezone_name: 'America/New_York', account_status: 1 };
  return {
    writes,
    network: {
      lookup: () => Promise.resolve(['157.240.1.35']),
      send: (_address: string, request: Request) => {
        const url = new URL(request.url);
        const path = url.pathname.replace(/^\/v[\d.]+/, '');
        const refuse = (message: string) => Promise.resolve(Response.json({ error: { message, type: 'OAuthException', code: 200 } }, { status: 403 }));
        if (request.method !== 'GET') {
          writes.push(`${request.method} ${path}`);
          return refuse('nothing is written here');
        }
        const fields = url.searchParams.get('fields') ?? '';
        const answer = (body: unknown) => Promise.resolve(Response.json(body));
        if (path === '/oauth/access_token') return answer({ access_token: 'system-user-key', token_type: 'bearer' });
        if (path === '/debug_token') return answer({ data: { app_id: APP.clientId, is_valid: true, type: 'SYSTEM_USER', expires_at: 0, scopes: key.scopes, granular_scopes: [] } });
        if (path === '/me/permissions') return answer({ data: key.permissions.map((permission) => ({ permission, status: 'granted' })) });
        if (path === '/me') return answer({ id: '9001' });
        if (path === '/me/adaccounts') return answer({ data: [account] });
        if (path === '/act_555' && fields.includes('user_tasks')) {
          if (key.tasksRefused === true) return refuse('Requires business_management permission to manage the object');
          return answer({ id: 'act_555', ...(key.tasks === undefined ? {} : { user_tasks: key.tasks }) });
        }
        if (path === '/act_555') return answer(account);
        return answer({ data: [] });
      },
    },
  };
}

async function connect(key: Key) {
  const { network, writes } = graph(key);
  const kept: string[] = [];
  const adapter = metaAds(APP, {
    network,
    now: () => Date.parse('2026-11-29T12:00:00Z'),
    keeper: {
      keep: (_place: unknown, held: { refs: readonly string[] }) => {
        kept.push(...held.refs);
        return Promise.resolve('ref_meta_1');
      },
    },
    signIn: { redirectUri: () => 'https://hooks.example.test/ads/meta-ads/callback', state: () => 'state', check: () => true },
  } as unknown as Parameters<typeof metaAds>[1]);
  const answer = await adapter.connect('sign-in-code', { place: { accountId: 'a', subAccountId: 's' } } as unknown as Parameters<typeof adapter.connect>[1]);
  return { answer: answer.ok ? { ok: true, rights: [...answer.rights].sort() } : { ok: false, reason: answer.reason }, kept, writes };
}

const READS = { ok: true, rights: ['ads-read'] };
const UNVERIFIED = { ok: true, rights: ['ads-read', 'ads-unverified'] };
const MAKES_ADS = { ok: true, rights: ['ads', 'ads-read'] };

it('answers a key Meta says may only read ads as reading them, whatever its tasks, never as making them', async () => {
  for (const tasks of [undefined, ['ANALYZE'], ['ADVERTISE', 'ANALYZE']]) {
    const { answer, kept, writes } = await connect({ scopes: ['ads_read', 'business_management'], permissions: ['ads_read', 'business_management'], ...(tasks ? { tasks } : {}) });
    expect({ answer, kept, writes }, `tasks ${String(tasks)}`).toEqual({ answer: READS, kept: ['act_555'], writes: [] });
  }
});

it('answers a key Meta lists no ad permissions for, whose ad account it reads, as reading ads with making them unverified, or as reading only where its tasks there may not advertise', async () => {
  const cases: [Partial<Key>, typeof READS][] = [[{ tasks: ['ANALYZE'] }, READS], [{}, UNVERIFIED], [{ tasksRefused: true }, UNVERIFIED]];
  for (const [key, rights] of cases) {
    const { answer, kept, writes } = await connect({ scopes: [], permissions: [], ...key });
    expect({ answer, kept, writes }, JSON.stringify(key)).toEqual({ answer: rights, kept: ['act_555'], writes: [] });
  }
});

it("answers such a key as making ads unverified, never as making them, when Meta's tasks for it on its ad account include ADVERTISE or MANAGE", async () => {
  for (const tasks of [['ADVERTISE', 'ANALYZE'], ['MANAGE', 'ADVERTISE', 'ANALYZE', 'DRAFT']]) {
    const { answer, writes } = await connect({ scopes: [], permissions: [], tasks });
    expect({ answer, writes }, tasks.join(',')).toEqual({ answer: UNVERIFIED, writes: [] });
  }
});

it('keeps a key Meta lists ads_management for as one that makes ads where its tasks may advertise, and unverified where Meta gives none', async () => {
  const listed = { scopes: ['ads_management', 'ads_read'], permissions: ['ads_management', 'ads_read'] };
  expect((await connect({ ...listed, tasks: ['ADVERTISE', 'ANALYZE'] })).answer).toEqual(MAKES_ADS);
  for (const key of [{}, { tasksRefused: true }]) expect((await connect({ ...listed, ...key })).answer, JSON.stringify(key)).toEqual(UNVERIFIED);
});
