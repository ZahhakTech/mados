// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createTenantDatabase, findVisitorScope, TenantAccessError } from '@mados/db';
import { isUuid, type TenantContext } from '@mados/shared';
import { SUB_ACCOUNT_HEADER, VISITOR_SESSION_HEADER, type Authenticate, type Authenticated, type KeyEnded, type PublicToken, type TokenRefused } from '@mados/tools';
import { sql } from 'drizzle-orm';
import { decodeJwt, errors, jwtVerify, type JWTPayload } from 'jose';
import type pg from 'pg';
import { edgePlace, requestOrigin, type ProxyTrust } from './forwarded.ts';
import { issuedTo, issuerForHost, type OidcProvider } from './provider.ts';
import { UNASSIGNED_STAFF_BRAND } from './unassigned-staff.ts';

export { SUB_ACCOUNT_HEADER, VISITOR_SESSION_HEADER };

export type RefusalReason =
  | 'no-token'
  | 'malformed'
  | 'host'
  | 'issuer'
  | 'signature'
  | 'expired'
  | 'client'
  | 'audience'
  | 'subject'
  | 'user'
  | 'brand'
  | 'grant'
  | 'sub-account'
  | 'opaque'
  | 'credential'
  | 'key-revoked'
  | 'key-expired'
  | 'scoped'
  | 'member'
  | 'restore'
  | 'path'
  | 'visitor';

export interface Grant {
  id: string;
  subAccountId: string | null;
}

export interface GrantLookup {
  find(query: { accountId: string; brandId: string; userId: string; clientId: string }): Promise<Grant | null>;
  byId?(query: { accountId: string; brandId: string; userId: string; grantId: string }): Promise<Grant | null>;
}

export const FRONT_ACCESS_PREFIX = 'mfa_';

export interface FrontTokens {
  via(request: Request): boolean;
  find(token: string): Promise<{ host: string; accountId: string; brandId: string; userId: string; grantId: string; signedInAt: number } | null>;
}

export const CREDENTIAL_PREFIXES = ['psk_', 'psa_'] as const;

export const SCOPED_PREFIX = 'pss_';

export type ScopedCredential = ScopedCredentialBase & ({ userId: string; openedAt: number; memberId?: never } | { memberId: string; permissionVersion: number; userId?: never; openedAt?: never });

interface ScopedCredentialBase {
  subAccountId: string;
  tools: readonly string[];
  object: string;
  expiresAt: number;
  origin?: string;
}

export interface ScopedCredentialLookup {
  find(query: { accountId: string; brandId: string; secretHash: string }): Promise<ScopedCredential | null>;
}

export const PORTAL_VISITOR_KINDS: readonly string[] = ['memberships.portal'];

export interface PortalMember {
  subAccountId: string;
  contactId: string;
  permissionVersion: number;
  sessionsFrom?: number;
}

export interface MemberLookup {
  find(query: { accountId: string; brandId: string; host: string; subject: string }): Promise<PortalMember | null>;
}

export interface CredentialEnded {
  ended: KeyEnded;
}

export interface Credential {
  appId: string;
  subAccountIds: readonly string[] | null;
  permissionVersion: number;
}

export interface CredentialLookup {
  find(query: { accountId: string; brandId: string; secretHash: string }): Promise<Credential | CredentialEnded | null>;
  findClient?(query: { accountId: string; brandId: string; clientId: string; subAccountId: string | null }): Promise<Credential | null>;
}

export interface AuthenticateOptions {
  pool: pg.Pool;
  sessionsFrom?: () => Promise<number | null>;
  provider: OidcProvider;
  grants?: GrantLookup;
  front?: FrontTokens;
  credentials?: CredentialLookup;
  scoped?: ScopedCredentialLookup;
  members?: MemberLookup;
  trust?: ProxyTrust;
  mcpPath?: string;
  clockToleranceSeconds?: number;
  algorithms?: readonly string[];
  now?: () => number;
  onRefusal?: (reason: RefusalReason) => void;
  visitorSessionKey?: Uint8Array;
}

const VISITOR_SESSION = /^vs1\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;

class Refused extends Error {
  readonly reason: RefusalReason;

  constructor(reason: RefusalReason) {
    super(reason);
    this.reason = reason;
  }
}

function toldOf(reason: RefusalReason): TokenRefused | null {
  if (reason === 'key-revoked') return { keyEnded: 'revoked' };
  if (reason === 'key-expired') return { keyEnded: 'expired' };
  return null;
}

function endedBefore(claims: JWTPayload, sessionsFrom: number | null | undefined): boolean {
  if (sessionsFrom === null || sessionsFrom === undefined) return false;
  const authTime = claims['auth_time'];
  const signedIn = typeof authTime === 'number' ? authTime : typeof claims.iat === 'number' ? claims.iat : 0;
  return signedIn < Math.floor(sessionsFrom / 1000);
}

function refuse(reason: RefusalReason): never {
  throw new Refused(reason);
}

const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;

function bearer(request: Request): string | null {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get('authorization') ?? '');
  return match?.[1] ?? null;
}

function joseRefusal(err: unknown): RefusalReason | null {
  if (err instanceof errors.JWTExpired) return 'expired';
  if (err instanceof errors.JWTClaimValidationFailed) {
    if (err.claim === 'iss') return 'issuer';
    if (err.claim === 'aud') return 'audience';
    return 'malformed';
  }
  if (
    err instanceof errors.JWSSignatureVerificationFailed ||
    err instanceof errors.JWKSNoMatchingKey ||
    err instanceof errors.JWKSMultipleMatchingKeys ||
    err instanceof errors.JOSEAlgNotAllowed ||
    err instanceof errors.JWSInvalid ||
    err instanceof errors.JOSENotSupported
  ) {
    return 'signature';
  }
  if (err instanceof errors.JWTInvalid) return 'malformed';
  return null;
}

function routedPath(url: string): string | null {
  const raw = new URL(url).pathname;
  if (!raw.includes('%')) return raw;
  let routed: string;
  let full: string;
  try {
    routed = decodeURI(raw);
    full = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (routed !== full || full.includes('%') || full.includes('\\')) return null;
  if (/(^|\/)\.{1,2}(\/|$)/.test(full)) return null;
  return full;
}

interface HostBrand {
  accountId: string;
  brandId: string;
}

interface Host extends HostBrand {
  kind: 'app' | 'portal';
  staff: boolean;
  subAccountId: string | null;
}

export function createAuthenticate(options: AuthenticateOptions): Authenticate {
  const { pool, provider } = options;
  const tenants = createTenantDatabase(pool);
  const now = options.now ?? Date.now;
  const tolerance = options.clockToleranceSeconds ?? 30;
  const algorithms = [...(options.algorithms ?? ['RS256'])];
  const mcpPath = options.mcpPath ?? '/mcp';
  const sessionKey = options.visitorSessionKey ?? randomBytes(32);
  if (sessionKey.length < 32) throw new Error('visitorSessionKey must be at least 32 bytes');

  const signSession = (random: string): string => createHmac('sha256', sessionKey).update(`visitor-session\n${random}`).digest('base64url');

  function visitorSession(request: Request): string {
    const sent = VISITOR_SESSION.exec(request.headers.get(VISITOR_SESSION_HEADER) ?? '');
    if (sent?.[1] !== undefined && sent[2] !== undefined) {
      const expected = Buffer.from(signSession(sent[1]));
      const given = Buffer.from(sent[2]);
      if (expected.length === given.length && timingSafeEqual(expected, given)) return sent[0];
    }
    const random = randomBytes(16).toString('base64url');
    return `vs1.${random}.${signSession(random)}`;
  }

  async function hostOf(host: string): Promise<Host | null> {
    const { rows } = await pool.query<{ account_id: string; brand_id: string; kind: string; staff: boolean | null; sub_account_id: string | null }>(
      'SELECT account_id, brand_id, kind, account_id = tenancy.install_account_id() AS staff, sub_account_id FROM identity.host_brand($1)',
      [host],
    );
    const row = rows[0];
    if (!row || (row.kind !== 'app' && row.kind !== 'portal')) return null;
    return { accountId: row.account_id, brandId: row.brand_id, kind: row.kind, staff: row.staff === true, subAccountId: row.sub_account_id };
  }

  async function signedInBeforeRestore(claims: JWTPayload): Promise<boolean> {
    const from = options.sessionsFrom ? await options.sessionsFrom() : null;
    if (from === null) return false;
    const authTime = claims['auth_time'];
    const signedIn = typeof authTime === 'number' ? authTime : typeof claims.iat === 'number' ? claims.iat : 0;
    return signedIn < Math.floor(from / 1000);
  }

  async function verifyJwt(token: string, issuer: string): Promise<JWTPayload> {
    let claimed: JWTPayload;
    try {
      claimed = decodeJwt(token);
    } catch {
      return refuse('malformed');
    }
    if (claimed.iss !== issuer) refuse('issuer');
    try {
      const { payload } = await jwtVerify(token, provider.keys(issuer), {
        issuer,
        algorithms,
        clockTolerance: tolerance,
        currentDate: new Date(now()),
        requiredClaims: ['sub', 'exp', 'iat'],
      });
      return payload;
    } catch (err) {
      const reason = joseRefusal(err);
      if (reason) refuse(reason);
      throw err;
    }
  }

  async function standing(brand: HostBrand, userId: string, subAccountId: string | null, allowAgencyConsole = false): Promise<{ permissionVersion: number; allowed: boolean; sessionsFrom: number | null }> {
    const ctx: TenantContext = {
      accountId: brand.accountId,
      subAccountId: null,
      principal: { kind: 'user', id: userId },
      permissionVersion: 0,
    };
    try {
      return await tenants.withTenant(ctx, async (tx) => {
        const result = await tx.execute<{ permission_version: string; reach: string; reaches_brand: boolean; other_brand: boolean; sessions_ended_at: Date | string | null; signed_in_at: Date | string | null }>(
          sql`SELECT u.permission_version, u.reach, u.sessions_ended_at, u.signed_in_at,
                     EXISTS (SELECT 1 FROM sub_accounts s WHERE s.brand_id = ${brand.brandId}::uuid AND tenancy.sub_account_live(s.account_id, s.id))
                       OR (${allowAgencyConsole} AND ${brand.brandId}::uuid IN (${sql.raw(UNASSIGNED_STAFF_BRAND)})) AS reaches_brand,
                     EXISTS (SELECT 1 FROM sub_accounts s WHERE s.id = ${subAccountId}::uuid AND s.brand_id <> ${brand.brandId}::uuid) AS other_brand
              FROM users u WHERE u.account_id = ${brand.accountId}::uuid AND u.id = ${userId}::uuid`,
        );
        const row = result.rows[0];
        if (!row) return refuse('user');
        const endedAt = row.sessions_ended_at === null ? null : new Date(row.sessions_ended_at).getTime();
        const signedInAt = row.signed_in_at === null ? null : new Date(row.signed_in_at).getTime();
        const ended = endedAt === null ? null : signedInAt === null || signedInAt < endedAt ? Number.POSITIVE_INFINITY : endedAt;
        return { permissionVersion: Number(row.permission_version), allowed: (row.reach === 'all' || row.reaches_brand) && !row.other_brand, sessionsFrom: ended };
      });
    } catch (err) {
      if (err instanceof TenantAccessError) refuse('user');
      throw err;
    }
  }

  async function asApp(request: Request, brand: HostBrand, token: string): Promise<Authenticated> {
    if (!options.credentials) return refuse('credential');
    const secretHash = createHash('sha256').update(token).digest('hex');
    const found = await options.credentials.find({ ...brand, secretHash });
    if (!found) return refuse('credential');
    if ('ended' in found) return refuse(found.ended === 'revoked' ? 'key-revoked' : 'key-expired');
    const named = request.headers.get(SUB_ACCOUNT_HEADER);
    if (named !== null && !isUuid(named)) return refuse('sub-account');
    return actAsApp(brand, found, named);
  }

  async function asScoped(brand: HostBrand, token: string): Promise<Authenticated> {
    if (!options.scoped) return refuse('scoped');
    const found = await options.scoped.find({ ...brand, secretHash: createHash('sha256').update(token).digest('hex') });
    if (!found || found.expiresAt <= now() || found.tools.length === 0 || found.object === '' || !isUuid(found.subAccountId)) return refuse('scoped');
    const limitedTo = { tools: [...found.tools], object: found.object, ...(found.origin === undefined ? {} : { origin: found.origin }) };
    if (found.memberId !== undefined) {
      if (found.memberId === '' || found.memberId.length > 200 || !Number.isSafeInteger(found.permissionVersion)) return refuse('scoped');
      const tenant: TenantContext = {
        accountId: brand.accountId,
        subAccountId: found.subAccountId,
        brandId: brand.brandId,
        principal: { kind: 'member', id: found.memberId },
        permissionVersion: found.permissionVersion,
        limitedTo,
      };
      const place = await brandOfSubAccount(tenant, found.subAccountId, brand.brandId);
      if (place === 'other') return refuse('brand');
      if (place === 'unknown') return refuse('scoped');
      return { tenant, surface: 'rest' };
    }
    if (!isUuid(found.userId)) return refuse('scoped');
    const { permissionVersion, allowed, sessionsFrom } = await standing(brand, found.userId, found.subAccountId);
    if (!allowed) return refuse('brand');
    if (sessionsFrom !== null && !(found.openedAt >= sessionsFrom)) return refuse('expired');
    const tenant: TenantContext = {
      accountId: brand.accountId,
      subAccountId: found.subAccountId,
      brandId: brand.brandId,
      principal: { kind: 'user', id: found.userId },
      permissionVersion,
      limitedTo,
    };
    return { tenant, surface: 'rest' };
  }

  async function actAsApp(brand: HostBrand, found: Credential, named: string | null): Promise<Authenticated> {
    const subAccountId = named ?? (found.subAccountIds?.length === 1 ? (found.subAccountIds[0] ?? null) : null);
    const tenant: TenantContext = {
      accountId: brand.accountId,
      subAccountId,
      brandId: brand.brandId,
      principal: { kind: 'app', id: found.appId },
      permissionVersion: found.permissionVersion,
    };
    const covered = subAccountId !== null && (found.subAccountIds === null || found.subAccountIds.includes(subAccountId));
    if (covered && (await brandOfSubAccount(tenant, subAccountId, brand.brandId)) === 'other') return refuse('brand');
    return { tenant, surface: 'rest' };
  }

  async function brandOfSubAccount(tenant: TenantContext, subAccountId: string, brandId: string): Promise<'same' | 'other' | 'unknown'> {
    try {
      return await tenants.withTenant(tenant, async (tx) => {
        const result = await tx.execute<{ brand_id: string }>(sql`SELECT brand_id FROM sub_accounts WHERE id = ${subAccountId}::uuid`);
        const row = result.rows[0];
        if (!row) return 'unknown';
        return row.brand_id === brandId ? 'same' : 'other';
      });
    } catch (err) {
      if (err instanceof TenantAccessError) return 'unknown';
      throw err;
    }
  }

  async function asMember(brand: HostBrand, host: string, token: string, issuer: string, onlySubAccount: string | null): Promise<Authenticated> {
    if (token.startsWith(SCOPED_PREFIX) || CREDENTIAL_PREFIXES.some((prefix) => token.startsWith(prefix))) return refuse('host');
    if (!JWT_SHAPE.test(token)) return refuse('malformed');
    const claims = await verifyJwt(token, issuer);
    const clientId = claims['azp'] ?? claims['client_id'];
    if (typeof clientId !== 'string' || clientId === '') return refuse('client');
    const { rows } = await pool.query<{ surface: string; audience: string }>('SELECT surface, audience FROM identity.host_client($1, $2)', [host, clientId]);
    const client = rows[0];
    if (!client) return refuse('client');
    if (client.surface !== 'portal') return refuse('host');
    if (!issuedTo(claims, clientId)) return refuse('client');
    const audience = typeof claims.aud === 'string' ? [claims.aud] : (claims.aud ?? []);
    if (!audience.includes(client.audience)) return refuse('audience');
    const subject = claims.sub ?? refuse('malformed');
    if (!options.members) return refuse('member');
    const found = await options.members.find({ ...brand, host, subject });
    if (!found || !isUuid(found.subAccountId) || !isUuid(found.contactId) || !Number.isSafeInteger(found.permissionVersion) || found.permissionVersion < 1) {
      return refuse('member');
    }
    if (onlySubAccount !== null && found.subAccountId !== onlySubAccount) return refuse('member');
    if (endedBefore(claims, found.sessionsFrom)) return refuse('member');
    const tenant: TenantContext = {
      accountId: brand.accountId,
      subAccountId: found.subAccountId,
      brandId: brand.brandId,
      principal: { kind: 'member', id: found.contactId },
      permissionVersion: found.permissionVersion,
    };
    if ((await brandOfSubAccount(tenant, found.subAccountId, brand.brandId)) !== 'same') return refuse('brand');
    return { tenant, surface: 'web' };
  }

  async function asOperator(request: Request, brand: HostBrand, host: string, token: string, issuer: string, onMcp: boolean): Promise<Authenticated> {
    if (onMcp) return refuse('host');
    if (token.startsWith(SCOPED_PREFIX)) return refuse('scoped');
    if (CREDENTIAL_PREFIXES.some((prefix) => token.startsWith(prefix))) return refuse('credential');
    if (!JWT_SHAPE.test(token)) return refuse('malformed');
    if (request.headers.get(SUB_ACCOUNT_HEADER) !== null) return refuse('sub-account');
    const claims = await verifyJwt(token, issuer);
    const clientId = claims['azp'] ?? claims['client_id'];
    if (typeof clientId !== 'string' || clientId === '') return refuse('client');
    const { rows } = await pool.query<{ surface: string; audience: string }>('SELECT surface, audience FROM identity.host_client($1, $2)', [host, clientId]);
    const client = rows[0];
    if (!client || (client.surface !== 'web' && client.surface !== 'cli')) return refuse('client');
    const audience = typeof claims.aud === 'string' ? [claims.aud] : (claims.aud ?? []);
    if (!audience.includes(client.audience)) return refuse('audience');
    const subject = claims.sub ?? refuse('malformed');
    const found = await pool.query<{ id: string | null }>('SELECT identity.subject_user($1, $2) AS id', [host, subject]);
    const userId = found.rows[0]?.id;
    if (!userId) return refuse('subject');
    if (await signedInBeforeRestore(claims)) return refuse('restore');
    const { permissionVersion, allowed, sessionsFrom } = await standing(brand, userId, null);
    if (!allowed) return refuse('brand');
    if (endedBefore(claims, sessionsFrom)) return refuse('expired');
    return {
      tenant: { accountId: brand.accountId, subAccountId: null, principal: { kind: 'operator', id: userId }, permissionVersion, brandId: brand.brandId },
      surface: client.surface,
    };
  }

  async function asFront(brand: HostBrand, host: string, token: string): Promise<Authenticated> {
    const found = options.front ? await options.front.find(token) : null;
    if (found === null) return refuse('grant');
    if (found.host !== host || found.accountId !== brand.accountId || found.brandId !== brand.brandId) return refuse('host');
    const grant = options.grants?.byId ? await options.grants.byId({ ...brand, userId: found.userId, grantId: found.grantId }) : null;
    if (grant === null) return refuse('grant');
    const restoredFrom = options.sessionsFrom ? await options.sessionsFrom() : null;
    if (restoredFrom !== null && found.signedInAt < restoredFrom) return refuse('restore');
    const { permissionVersion, allowed, sessionsFrom } = await standing(brand, found.userId, null);
    if (!allowed) return refuse('brand');
    if (sessionsFrom !== null && found.signedInAt < sessionsFrom) return refuse('expired');
    if (grant.subAccountId !== null && !(await standing(brand, found.userId, grant.subAccountId)).allowed) return refuse('brand');
    return {
      tenant: {
        accountId: brand.accountId,
        subAccountId: grant.subAccountId,
        principal: { kind: 'connected-assistant', id: grant.id, onBehalfOf: found.userId },
        permissionVersion,
        brandId: brand.brandId,
      },
      surface: 'mcp',
    };
  }

  async function authenticate(request: Request): Promise<Authenticated> {
    const token = bearer(request);
    if (token === null) return refuse('no-token');
    const origin = requestOrigin(request, options.trust);
    if (!origin) return refuse('host');
    const host = await hostOf(origin.host);
    if (!host) return refuse('host');
    const brand: HostBrand = { accountId: host.accountId, brandId: host.brandId };
    const issuer = issuerForHost(origin.host);
    const path = routedPath(request.url);
    if (path === null) return refuse('path');
    const onMcp = path === mcpPath || path.startsWith(`${mcpPath}/`);
    if (token.startsWith(FRONT_ACCESS_PREFIX)) {
      if (!onMcp || options.front === undefined || !options.front.via(request)) return refuse('opaque');
      if (host.kind !== 'app' || host.staff) return refuse('host');
      return asFront(brand, origin.host, token);
    }
    if (host.kind === 'portal') {
      if (onMcp) return refuse('host');
      return asMember(brand, origin.host, token, issuer, host.subAccountId);
    }
    if (host.staff) return asOperator(request, brand, origin.host, token, issuer, onMcp);

    if (token.startsWith(SCOPED_PREFIX)) {
      if (onMcp) return refuse('opaque');
      return asScoped(brand, token);
    }
    if (CREDENTIAL_PREFIXES.some((prefix) => token.startsWith(prefix))) {
      if (onMcp) return refuse('opaque');
      return asApp(request, brand, token);
    }
    if (!JWT_SHAPE.test(token)) return refuse(onMcp ? 'opaque' : 'malformed');
    const claims = await verifyJwt(token, issuer);
    const azp = claims['azp'] ?? claims['client_id'];
    if (typeof azp !== 'string' || azp === '') return refuse('client');
    const clientId = azp;
    const subject = claims.sub ?? refuse('malformed');
    let surface: 'web' | 'cli' | 'app' | 'mcp' = 'mcp';
    let appClientId: string | null = null;
    if (!onMcp) {
      const { rows } = await pool.query<{ surface: 'web' | 'cli' | 'app'; audience: string; app_client_id: string | null }>(
        'SELECT surface, audience, app_client_id FROM identity.host_client($1, $2)',
        [origin.host, clientId],
      );
      const client = rows[0];
      if (!client) return refuse('client');
      const audience = typeof claims.aud === 'string' ? [claims.aud] : (claims.aud ?? []);
      if (!audience.includes(client.audience)) return refuse('audience');
      surface = client.surface;
      appClientId = client.app_client_id;
    }

    const { rows } = await pool.query<{ id: string | null }>('SELECT identity.subject_user($1, $2) AS id', [origin.host, subject]);
    const userId = rows[0]?.id;
    if (!userId) return refuse('subject');
    if (await signedInBeforeRestore(claims)) return refuse('restore');
    const named = onMcp ? null : request.headers.get(SUB_ACCOUNT_HEADER);
    if (named !== null && !isUuid(named)) return refuse('sub-account');
    if (surface === 'app') {
      const person = await standing(brand, userId, null);
      if (!person.allowed) return refuse('brand');
      if (endedBefore(claims, person.sessionsFrom)) return refuse('expired');
      const found = options.credentials?.findClient ? await options.credentials.findClient({ ...brand, clientId: appClientId ?? clientId, subAccountId: named }) : null;
      if (!found) return refuse('client');
      return actAsApp(brand, found, named);
    }
    const { permissionVersion, allowed, sessionsFrom } = await standing(brand, userId, named, !onMcp);
    if (!allowed) return refuse('brand');
    if (endedBefore(claims, sessionsFrom)) return refuse('expired');

    if (onMcp) {
      const grant = options.grants ? await options.grants.find({ ...brand, userId, clientId }) : null;
      if (!grant) return refuse('grant');
      if (grant.subAccountId !== null && !(await standing(brand, userId, grant.subAccountId)).allowed) return refuse('brand');
      return {
        tenant: {
          accountId: brand.accountId,
          subAccountId: grant.subAccountId,
          principal: { kind: 'connected-assistant', id: grant.id, onBehalfOf: userId },
          permissionVersion,
          brandId: brand.brandId,
        },
        surface: 'mcp',
      };
    }

    const subAccountId = named;
    return {
      tenant: {
        accountId: brand.accountId,
        subAccountId,
        principal: { kind: 'user', id: userId },
        permissionVersion,
        brandId: brand.brandId,
      },
      surface,
    };
  }

  async function visitor(request: Request, token: PublicToken): Promise<Authenticated> {
    if (request.headers.has('authorization')) return refuse('visitor');
    const origin = requestOrigin(request, options.trust);
    if (!origin) return refuse('host');
    const host = await hostOf(origin.host);
    if (!host) return refuse('host');
    if (host.kind === 'portal' && !PORTAL_VISITOR_KINDS.includes(token.kind)) return refuse('visitor');
    const brand: HostBrand = { accountId: host.accountId, brandId: host.brandId };
    const path = routedPath(request.url);
    if (path === null) return refuse('path');
    if (path === mcpPath || path.startsWith(`${mcpPath}/`)) return refuse('visitor');
    const subAccountId = await findVisitorScope(pool, brand, token);
    if (subAccountId === null) return refuse('visitor');
    if (host.subAccountId !== null && subAccountId !== host.subAccountId) return refuse('visitor');
    const session = visitorSession(request);
    const page = createHash('sha256').update(`${token.kind}\n${token.value}`).digest('hex').slice(0, 32);
    const visitor = createHash('sha256').update(session).digest('hex').slice(0, 32);
    return {
      tenant: {
        accountId: brand.accountId,
        subAccountId,
        principal: { kind: 'visitor', id: `page:${page}:${visitor}` },
        permissionVersion: 1,
      },
      surface: 'rest',
      visitorSession: session,
      clientAddress: origin.clientAddress,
      clientPlace: edgePlace(request, options.trust),
      clientAgent: request.headers.get('user-agent')?.slice(0, 500) ?? null,
    };
  }

  async function hostVisitor(request: Request, page: { portal?: boolean } = {}): Promise<Authenticated> {
    if (request.headers.has('authorization')) return refuse('visitor');
    const origin = requestOrigin(request, options.trust);
    if (!origin) return refuse('host');
    const host = await hostOf(origin.host);
    if (!host || (host.kind !== 'app' && !(host.kind === 'portal' && page.portal === true))) return refuse('host');
    const brand: HostBrand = { accountId: host.accountId, brandId: host.brandId };
    const path = routedPath(request.url);
    if (path === null) return refuse('path');
    if (path === mcpPath || path.startsWith(`${mcpPath}/`)) return refuse('visitor');
    const session = visitorSession(request);
    const visitor = createHash('sha256').update(session).digest('hex').slice(0, 32);
    return {
      tenant: {
        accountId: brand.accountId,
        subAccountId: null,
        brandId: brand.brandId,
        principal: { kind: 'visitor', id: `host:${origin.host}:${visitor}` },
        permissionVersion: 1,
      },
      surface: 'rest',
      visitorSession: session,
      clientAddress: origin.clientAddress,
      clientPlace: edgePlace(request, options.trust),
      clientAgent: request.headers.get('user-agent')?.slice(0, 500) ?? null,
    };
  }

  const refusing =
    <A extends unknown[]>(fn: (request: Request, ...rest: A) => Promise<Authenticated>) =>
    async (request: Request, ...rest: A): Promise<Authenticated | null> => {
      try {
        return await fn(request, ...rest);
      } catch (err) {
        if (err instanceof Refused) {
          options.onRefusal?.(err.reason);
          return null;
        }
        throw err;
      }
    };

  async function subAccount(tenant: TenantContext, subAccountId: string): Promise<boolean> {
    const { principal, brandId } = tenant;
    if (!isUuid(subAccountId) || brandId === undefined || principal.kind !== 'connected-assistant' || principal.onBehalfOf === undefined) return false;
    try {
      return (await standing({ accountId: tenant.accountId, brandId }, principal.onBehalfOf, subAccountId)).allowed;
    } catch (err) {
      if (err instanceof Refused) return false;
      throw err;
    }
  }

  const telling = async (request: Request): Promise<Authenticated | TokenRefused | null> => {
    try {
      return await authenticate(request);
    } catch (err) {
      if (err instanceof Refused) {
        options.onRefusal?.(err.reason);
        return toldOf(err.reason);
      }
      throw err;
    }
  };

  return Object.assign(telling, { visitor: refusing(visitor), hostVisitor: refusing(hostVisitor), subAccount });
}
