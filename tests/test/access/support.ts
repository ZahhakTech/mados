// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { newId } from '@mados/shared';
import pg from 'pg';
import {
  boot,
  cliDriver,
  cloneTemplate,
  dropDatabase,
  mcpDriver,
  restDriver,
  type BootOptions,
  type BrandInfo,
  type DatabaseTarget,
  type Driver,
  type DriverSurface,
  type Harness,
  type HarnessGrant,
  type Outcome,
  type UserInfo,
} from '../../src/index.ts';

export const SURFACES: readonly DriverSurface[] = ['rest', 'cli', 'mcp'];

export const BAY = { name: 'Bay', host: 'app.bay.example', web: 'bay-web', cli: 'bay-cli', audience: 'bay-staff' } as const;

export const UNAUTHENTICATED = { ok: false, status: 401, error: { code: 'unauthenticated' } } as const;
export const NOT_FOUND = { ok: false, status: 404, error: { code: 'not_found', message: 'Not found.' } } as const;
export const FORBIDDEN = { ok: false, status: 403, error: { code: 'forbidden' } } as const;

export interface AccessHarness extends Harness {
  drop(): Promise<void>;
}

async function addBay(target: DatabaseTarget): Promise<void> {
  const client = new pg.Client({ connectionString: target.migrator });
  await client.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ id: string }>("SELECT id FROM accounts WHERE name = 'Harbor'");
    const accountId = rows[0]?.id;
    if (!accountId) throw new Error('the seed has no Harbor');
    const brandId = newId();
    await client.query('INSERT INTO brands (account_id, id, name, is_default) VALUES ($1, $2, $3, false)', [accountId, brandId, BAY.name]);
    await client.query(`INSERT INTO identity.hosts (account_id, brand_id, host, kind) VALUES ($1, $2, $3, 'app')`, [accountId, brandId, BAY.host]);
    await client.query(
      `INSERT INTO identity.clients (account_id, brand_id, host, surface, client_id, audience)
       VALUES ($1, $2, $3, 'web', $4, $6), ($1, $2, $3, 'cli', $5, $6)`,
      [accountId, brandId, BAY.host, BAY.web, BAY.cli, BAY.audience],
    );
    await client.query("UPDATE sub_accounts SET brand_id = $2 WHERE account_id = $1 AND name = 'Birch'", [accountId, brandId]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    await client.end();
  }
}

export async function bootWithBay(options: Omit<BootOptions, 'database'> = {}): Promise<AccessHarness> {
  const database = await cloneTemplate();
  try {
    await addBay(database);
    const h = await boot({ ...options, database });
    return Object.assign(h, {
      async drop() {
        await h.close();
        await dropDatabase(database);
      },
    });
  } catch (err) {
    await dropDatabase(database);
    throw err;
  }
}

export interface Attempt {
  host: string;
  token: string | null;
  subAccountId?: string | null;
}

export function driverFor(h: Harness, surface: DriverSurface, attempt: Attempt): Driver {
  const ctx = {
    registry: h.registry,
    client: h.client,
    fetch: h.fetch,
    host: attempt.host,
    subAccountId: attempt.subAccountId ?? null,
    token: () => Promise.resolve(attempt.token),
  };
  if (surface === 'rest') return restDriver(ctx);
  if (surface === 'cli') return cliDriver(ctx);
  return mcpDriver(ctx);
}

export async function onEverySurface(
  h: Harness,
  make: (surface: DriverSurface) => Promise<Attempt>,
  tool = 'notes.add',
  input: unknown = { body: 'attack' },
): Promise<Record<DriverSurface, Outcome>> {
  const out: Partial<Record<DriverSurface, Outcome>> = {};
  for (const surface of SURFACES) out[surface] = await driverFor(h, surface, await make(surface)).call(tool, input);
  return out as Record<DriverSurface, Outcome>;
}

export function staffClient(brand: BrandInfo, surface: 'rest' | 'cli'): string {
  return surface === 'rest' ? brand.clients.web : brand.clients.cli;
}

export interface TokenOverrides {
  host?: string;
  clientId?: string;
  subject?: string;
  audience?: readonly string[];
  lifetimeSeconds?: number;
}

export async function staffToken(h: Harness, user: UserInfo, brand: BrandInfo, surface: 'rest' | 'cli', over: TokenOverrides = {}): Promise<string> {
  const clientId = over.clientId ?? staffClient(brand, surface);
  const tokens = await h.provider.issue({
    host: over.host ?? brand.host,
    clientId,
    subject: over.subject ?? user.subject,
    audience: over.audience ?? [clientId, brand.audience],
    ...(over.lifetimeSeconds === undefined ? {} : { lifetimeSeconds: over.lifetimeSeconds }),
  });
  return tokens.accessToken;
}

export function grantFor(h: Harness, user: UserInfo, brand: BrandInfo, subAccountId: string | null): HarnessGrant {
  return h.grants.add({ accountId: user.accountId, brandId: brand.id, sponsorId: user.id, subAccountId });
}

export async function assistantToken(h: Harness, user: UserInfo, brand: BrandInfo, grant: HarnessGrant, over: TokenOverrides = {}): Promise<string> {
  const tokens = await h.provider.issue({
    host: over.host ?? brand.host,
    clientId: over.clientId ?? grant.clientId,
    subject: over.subject ?? user.subject,
    audience: over.audience ?? ['shared-dcr-project'],
    ...(over.lifetimeSeconds === undefined ? {} : { lifetimeSeconds: over.lifetimeSeconds }),
  });
  return tokens.accessToken;
}

export async function tokenFor(
  h: Harness,
  surface: DriverSurface,
  user: UserInfo,
  brand: BrandInfo,
  grant: HarnessGrant,
  over: TokenOverrides = {},
): Promise<string> {
  return surface === 'mcp' ? assistantToken(h, user, brand, grant, over) : staffToken(h, user, brand, surface, over);
}

const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

export type Signer = { alg: 'none' } | { alg: 'RS256'; key: KeyObject; kid?: string } | { alg: 'HS256'; secret: string | Buffer; kid?: string };

export function forge(payload: Record<string, unknown>, signer: Signer): string {
  const header: Record<string, unknown> = { alg: signer.alg, typ: 'JWT' };
  if (signer.alg !== 'none' && signer.kid !== undefined) header['kid'] = signer.kid;
  const input = `${part(header)}.${part(payload)}`;
  if (signer.alg === 'none') return `${input}.`;
  if (signer.alg === 'HS256') return `${input}.${createHmac('sha256', signer.secret).update(input).digest('base64url')}`;
  return `${input}.${sign('sha256', Buffer.from(input), signer.key).toString('base64url')}`;
}

export function attackerKey(): { privateKey: KeyObject; publicKey: KeyObject } {
  return generateKeyPairSync('rsa', { modulusLength: 2048 });
}

export function staffClaims(user: UserInfo, brand: BrandInfo, surface: 'rest' | 'cli' = 'rest'): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  const clientId = staffClient(brand, surface);
  return {
    iss: `https://${brand.host}`,
    sub: user.subject,
    aud: [clientId, brand.audience],
    azp: clientId,
    client_id: clientId,
    iat: now,
    exp: now + 300,
    jti: randomUUID(),
  };
}

export function publishedKey(h: Harness, host: string): { kid: string; jwk: Record<string, unknown> } {
  const set = h.provider.jwks(`https://${host}`);
  const jwk = set?.keys[0];
  if (!jwk || typeof jwk.kid !== 'string') throw new Error(`no key published on ${host}`);
  return { kid: jwk.kid, jwk: jwk };
}

export async function setDeactivated(h: Harness, user: UserInfo, deactivated: boolean): Promise<void> {
  await h.pools.migrator.query(`UPDATE users SET deactivated_at = ${deactivated ? 'now()' : 'NULL'} WHERE account_id = $1 AND id = $2`, [
    user.accountId,
    user.id,
  ]);
}

export async function setHostRemoved(h: Harness, host: string, removed: boolean): Promise<void> {
  await h.pools.migrator.query(`UPDATE identity.hosts SET removed_at = ${removed ? 'now()' : 'NULL'} WHERE host = $1`, [host]);
}

export function noteId(outcome: Outcome): string {
  if (!outcome.ok) throw new Error(`expected a note, got ${JSON.stringify(outcome)}`);
  return (outcome.data as { id: string }).id;
}
