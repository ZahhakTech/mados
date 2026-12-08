// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { promises as dnsPromises } from 'node:dns';
import type { EdgeProvider } from '@mados/edge';
import type { SignInHosts } from '@mados/identity';
import type { RecordUndoTarget } from '@mados/record-core';
import { UNSET_NEUTRAL_DOMAIN, canonicalSystemEmails, productName, type LinkHost, type SystemEmailOverrides } from '@mados/shared';
import type { AnyTool } from '@mados/tools';
import type { Pool } from 'pg';
import { createHostsWorker, type HostsWorker, type PortalDomain } from './hosts-worker.ts';
import { BRAND_KIND, DOMAIN_KIND, MENU_KIND, brandUndoTarget, neutralHostFor, readImageLink, systemSender, type BrandHosts, type SystemSender } from './store.ts';
import { brandTools } from './tools/brands.ts';
import { domainUndoTarget } from './domain-store.ts';
import { domainTools, type DnsResolver } from './tools/domains.ts';
import { menuTools, menuUndoTarget } from './tools/menu.ts';
import { systemEmailTools } from './tools/system-emails.ts';

export type { DnsResolver, SystemSender };
export { neutralHostFor };

export interface BrandsOptions {
  pools: { migrator: Pool };
  installLinks?: { termsUrl?: string | null; privacyUrl?: string | null };
  googleAppName?: string;
  neutralDomain?: string;
  imageOrigin?: string;
  key?: Buffer;
  dns?: DnsResolver;
  hostsPollMs?: number;
  signInHosts?: SignInHosts;
  edge?: EdgeProvider;
  portalDomains?: () => Promise<readonly PortalDomain[]>;
  now?: () => number;
  onError?: (error: unknown) => void;
}

export interface BrandsModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  images: { fetch(request: Request): Promise<Response> };
  hosts: HostsWorker;
  sender: (accountId: string, subAccountId: string | null, brandId?: string) => Promise<SystemSender | null>;
}

const DEFAULT_NEUTRAL_DOMAIN = UNSET_NEUTRAL_DOMAIN;

export function brandSender(options: { migrator: Pool; neutralDomain?: string; key?: Buffer; imageOrigin?: string }): (accountId: string, subAccountId: string | null, brandId?: string) => Promise<SystemSender | null> {
  const neutralDomain = options.neutralDomain ?? DEFAULT_NEUTRAL_DOMAIN;
  const images = options.key === undefined ? {} : { key: options.key, imageOrigin: options.imageOrigin ?? `https://images.${neutralDomain}` };
  return (accountId, subAccountId, brandId) => systemSender(options.migrator, { neutralDomain, ...images }, accountId, subAccountId, brandId);
}

export function brandSystemEmails(options: { migrator: Pool }): (accountId: string, brandId: string) => Promise<SystemEmailOverrides> {
  return async (accountId, brandId) => {
    const { rows } = await options.migrator.query<{ system_emails: unknown }>(
      `SELECT s.system_emails FROM brand_settings s JOIN brand_plan_access p USING (account_id, brand_id)
        WHERE s.account_id = $1 AND s.brand_id = $2 AND s.deleted_at IS NULL AND p.full_branding`,
      [accountId, brandId],
    );
    return canonicalSystemEmails(rows[0]?.system_emails);
  };
}

export function brandPaymentAccount(options: { migrator: Pool }): (accountId: string, subAccountId: string) => Promise<string | null> {
  return async (accountId, subAccountId) => {
    const { rows } = await options.migrator.query<{ id: string | null }>(
      `SELECT s.payment_account_id::text AS id FROM public.sub_accounts sa
         JOIN brand_settings s ON s.account_id = sa.account_id AND s.brand_id = sa.brand_id AND s.deleted_at IS NULL
        WHERE sa.id = $1 AND sa.account_id = $2`,
      [subAccountId, accountId],
    );
    return rows[0]?.id ?? null;
  };
}

export function brandLinkHost(options: { migrator: Pool; neutralDomain?: string }): LinkHost {
  const hosts = { neutralDomain: options.neutralDomain ?? DEFAULT_NEUTRAL_DOMAIN };
  return async (place) => {
    const { rows } = await options.migrator.query<{ id: string; name: string; host: string | null }>(
      `SELECT b.id, b.name, coalesce(CASE WHEN p.own_domains THEN s.link_host END, s.neutral_host) AS host FROM public.brands b
         JOIN brand_plan_access p ON p.account_id = b.account_id AND p.brand_id = b.id
         LEFT JOIN brand_settings s ON s.account_id = b.account_id AND s.brand_id = b.id AND s.deleted_at IS NULL
        WHERE b.account_id = $1
          AND CASE WHEN $2::uuid IS NOT NULL THEN b.id = (SELECT sa.brand_id FROM public.sub_accounts sa WHERE sa.id = $2 AND sa.account_id = $1)
                   WHEN $3::uuid IS NOT NULL THEN b.id = $3
                   ELSE b.is_default END`,
      [place.accountId, place.subAccountId, place.brandId ?? null],
    );
    const brand = rows[0];
    return brand === undefined ? null : (brand.host ?? neutralHostFor(hosts, brand.id, brand.name));
  };
}

const APP_HOSTS = `b.id, b.name, s.neutral_host AS neutral,
              (SELECT d.host FROM brand_serving_domains d WHERE d.account_id = b.account_id AND d.brand_id = b.id AND d.purpose = 'app' AND d.status = 'verified' AND d.removed_at IS NULL LIMIT 1) AS app,
              -- A host that answers for the Brand now (identity's): its own domain before its neutral host,
              -- as brands.theme.get's appHost prefers a verified app domain.
              (SELECT h.host FROM identity.hosts h WHERE h.account_id = b.account_id AND h.brand_id = b.id AND h.kind = 'app' AND h.removed_at IS NULL
                  AND EXISTS (SELECT 1 FROM identity.host_brand(h.host))
                ORDER BY (h.host IS NOT DISTINCT FROM s.neutral_host), h.host
                LIMIT 1) AS live`;
interface AppHostsRow {
  id: string;
  name: string;
  app: string | null;
  neutral: string | null;
  live: string | null;
}
const appHostOf = (hosts: { neutralDomain: string }, brand: AppHostsRow): string => brand.live ?? brand.app ?? brand.neutral ?? neutralHostFor(hosts, brand.id, brand.name);

export function signInRecipient(migrator: Pool, installHosts: readonly string[]): (ask: { origin: string | null; subAccountId: string; userId: string | null }) => Promise<{ product: string; subAccount: string; account: string; user: string | null } | null> {
  return async (ask) => {
    const host = ask.origin === null ? null : new URL(ask.origin).host;
    if (host !== null && installHosts.includes(host)) return null;
    const { rows } = await migrator.query<{ held: boolean; product: string | null; sub_account: string | null; account: string | null; started_by: string | null }>(
      `SELECT EXISTS (SELECT 1 FROM public.brand_settings s WHERE s.neutral_host = $3 AND s.deleted_at IS NULL) AS held,
              b.name AS product, sa.name AS sub_account, a.name AS account, u.name || ' (' || u.email || ')' AS started_by
         FROM (SELECT $1::uuid AS id) asked
         LEFT JOIN public.sub_accounts sa ON sa.id = asked.id
         LEFT JOIN public.accounts a ON a.id = sa.account_id
         LEFT JOIN public.brands b ON b.account_id = sa.account_id AND b.id = sa.brand_id
         LEFT JOIN public.users u ON u.account_id = sa.account_id AND u.id = $2::uuid`,
      [ask.subAccountId, ask.userId, host],
    );
    const row = rows[0];
    if (row?.held) return null;
    return { product: row?.product ?? productName(), subAccount: row?.sub_account ?? 'Unknown', account: row?.account ?? 'Unknown', user: row?.started_by ?? null };
  };
}

export function brandAppHost(options: { migrator: Pool; neutralDomain?: string; liveOnly?: boolean }): (place: { accountId: string; subAccountId: string | null }) => Promise<string | null> {
  const hosts = { neutralDomain: options.neutralDomain ?? DEFAULT_NEUTRAL_DOMAIN };
  return async (place) => {
    const { rows } = await options.migrator.query<AppHostsRow>(
      `SELECT ${APP_HOSTS}
         FROM public.brands b
         LEFT JOIN brand_settings s ON s.account_id = b.account_id AND s.brand_id = b.id AND s.deleted_at IS NULL
        WHERE b.account_id = $1
          AND CASE WHEN $2::uuid IS NOT NULL THEN b.id = (SELECT sa.brand_id FROM public.sub_accounts sa WHERE sa.id = $2 AND sa.account_id = $1)
                   ELSE b.is_default END`,
      [place.accountId, place.subAccountId],
    );
    const brand = rows[0];
    if (brand === undefined) return null;
    return options.liveOnly ? brand.live : appHostOf(hosts, brand);
  };
}

export function linkDomainAppHost(options: { migrator: Pool; neutralDomain?: string }): (host: string) => Promise<string | null> {
  const hosts = { neutralDomain: options.neutralDomain ?? DEFAULT_NEUTRAL_DOMAIN };
  return async (host) => {
    const { rows } = await options.migrator.query<AppHostsRow>(
      `SELECT ${APP_HOSTS}
         FROM brand_serving_domains l
         JOIN public.brands b ON b.account_id = l.account_id AND b.id = l.brand_id
         LEFT JOIN brand_settings s ON s.account_id = b.account_id AND s.brand_id = b.id AND s.deleted_at IS NULL
        WHERE l.host = $1 AND l.purpose = 'links' AND l.status = 'verified' AND l.removed_at IS NULL`,
      [host],
    );
    const brand = rows[0];
    return brand === undefined ? null : appHostOf(hosts, brand);
  };
}

export const systemDns: DnsResolver = {
  async txt(name) {
    try {
      return (await dnsPromises.resolveTxt(name)).map((chunks) => chunks.join(''));
    } catch {
      return [];
    }
  },
  async cname(name) {
    try {
      return await dnsPromises.resolveCname(name);
    } catch {
      return [];
    }
  },
};

export function createBrands(options: BrandsOptions): BrandsModule {
  const neutralDomain = options.neutralDomain ?? DEFAULT_NEUTRAL_DOMAIN;
  const hosts: BrandHosts = {
    neutralDomain,
    imageOrigin: options.imageOrigin ?? `https://images.${neutralDomain}`,
    key: options.key ?? randomBytes(32),
  };
  const dns = options.dns ?? systemDns;
  const tools = [...brandTools(hosts, { termsUrl: options.installLinks?.termsUrl ?? null, privacyUrl: options.installLinks?.privacyUrl ?? null }, productName(options.googleAppName)), ...domainTools(hosts, dns, options.now ?? Date.now, options.edge !== undefined), ...menuTools(hosts), ...systemEmailTools(hosts)];
  const undoTargets: Record<string, RecordUndoTarget> = {
    [BRAND_KIND]: brandUndoTarget(),
    [DOMAIN_KIND]: domainUndoTarget,
    [MENU_KIND]: menuUndoTarget,
  };
  const images = {
    async fetch(request: Request): Promise<Response> {
      if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      const token = new URL(request.url).pathname.split('/').pop() ?? '';
      const claims = readImageLink(hosts, token);
      if (!claims) return new Response('Not found', { status: 404 });
      const { rows } = await options.pools.migrator.query<{ image: { contentType: string; contentBase64: string } | null }>(
        `SELECT ${claims.w === 'logo' ? 'logo' : 'favicon'} AS image FROM brand_settings WHERE account_id = $1 AND brand_id = $2 AND deleted_at IS NULL`,
        [claims.a, claims.b],
      );
      const image = rows[0]?.image;
      if (!image) return new Response('Not found', { status: 404 });
      const headers: Record<string, string> = { 'content-type': image.contentType, 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=600' };
      if (image.contentType === 'image/svg+xml') headers['content-disposition'] = 'attachment';
      return new Response(Buffer.from(image.contentBase64, 'base64'), { status: 200, headers });
    },
  };
  const worker = createHostsWorker({
    migrator: options.pools.migrator,
    ...(options.signInHosts === undefined ? {} : { signInHosts: options.signInHosts }),
    ...(options.edge === undefined ? {} : { edge: options.edge }),
    ...(options.portalDomains === undefined ? {} : { portalDomains: options.portalDomains }),
    ...(options.hostsPollMs === undefined ? {} : { pollMs: options.hostsPollMs }),
    ...(options.onError === undefined ? {} : { onError: options.onError }),
  });
  return { tools, undoTargets, images, hosts: worker, sender: (accountId, subAccountId, brandId) => systemSender(options.pools.migrator, hosts, accountId, subAccountId, brandId) };
}

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
