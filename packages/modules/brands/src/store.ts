// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ACCOUNT_PLAN_LIMIT, changed, forbidden, invalid, json, notFound, one, requireAccountPlanFeature, rows, slug, type RecordUndoTarget } from '@mados/record-core';
import { SYSTEM_EMAIL_KINDS, canonicalSystemEmails, routable, type SystemEmailOverrides } from '@mados/shared';
import { readClaims, signClaims, type ToolContext } from '@mados/tools';
import type { ClientBase, Pool } from 'pg';
import type { BrandDomainOut, BrandOut, Colours, Image, Layout } from './shapes.ts';

export const BRAND_KIND = 'brand';
export const DOMAIN_KIND = 'brand-domain';
export const MENU_KIND = 'brand-menu';

export interface BrandHosts {
  neutralDomain: string;
  imageOrigin: string;
  key: Buffer;
}

export interface BrandState {
  name: string;
  isDefault: boolean;
  logo: Image | null;
  favicon: Image | null;
  colours: Colours;
  defaultLocale: string;
  helpUrl: string | null;
  termsUrl: string | null;
  privacyUrl: string | null;
  neutralHost: string;
  linkHost: string | null;
  emailDomain: string | null;
  emailFromName: string | null;
  layout: Layout;
  paymentAccountId: string | null;
  css: string;
  words: Record<string, Record<string, string>>;
  systemEmails: SystemEmailOverrides;
}

export interface BrandRow extends BrandState {
  id: string;
  version: number;
  stored: boolean;
  available: boolean;
  fullBranding: boolean;
  ownDomains: boolean;
  createdAt: Date;
}

interface DbRow {
  id: string;
  name: string;
  is_default: boolean;
  available: boolean;
  full_branding: boolean;
  own_domains: boolean;
  created_at: Date;
  logo: Image | null;
  favicon: Image | null;
  colours: Colours | null;
  default_locale: string | null;
  help_url: string | null;
  terms_url: string | null;
  privacy_url: string | null;
  neutral_host: string | null;
  link_host: string | null;
  email_domain: string | null;
  email_from_name: string | null;
  layout: Layout | null;
  payment_account_id: string | null;
  css: string | null;
  words: Record<string, Record<string, string>> | null;
  system_emails: unknown;
  version: string | null;
}

export const DEFAULT_COLOURS: Colours = { primary: '#1f6feb' };
export const DEFAULT_LAYOUT: Layout = { kind: 'side', collapsed: false };

export function neutralHostFor(hosts: Pick<BrandHosts, 'neutralDomain'>, id: string, name: string): string {
  const base = (slug(name) || 'brand').slice(0, 40).replace(/-$/, '');
  return `${base}-${id.replace(/-/g, '').slice(-8)}.${hosts.neutralDomain}`;
}

const BRAND_COLUMNS = `b.id, b.name, b.is_default, b.created_at, p.available, p.full_branding, p.own_domains, s.logo, s.favicon, s.colours, s.default_locale, s.help_url, s.terms_url, s.privacy_url, s.neutral_host,
       s.link_host, s.email_domain, s.email_from_name, s.layout, s.payment_account_id, s.css, s.words, s.system_emails, s.version::text AS version`;
const BRAND_FROM = `FROM brands b JOIN brand_plan_access p ON p.account_id = b.account_id AND p.brand_id = b.id
  LEFT JOIN brand_settings s ON s.account_id = b.account_id AND s.brand_id = b.id`;
const SELECT = `SELECT ${BRAND_COLUMNS} ${BRAND_FROM}
 WHERE b.account_id = tenancy.account_id() AND s.deleted_at IS NULL`;

function toRow(hosts: Pick<BrandHosts, 'neutralDomain'>, r: DbRow): BrandRow {
  return {
    id: r.id,
    name: r.name,
    isDefault: r.is_default,
    available: r.available,
    fullBranding: r.full_branding,
    ownDomains: r.own_domains,
    createdAt: r.created_at,
    logo: r.logo,
    favicon: r.favicon,
    colours: r.colours ?? DEFAULT_COLOURS,
    defaultLocale: r.default_locale ?? 'en',
    helpUrl: r.help_url,
    termsUrl: r.terms_url,
    privacyUrl: r.privacy_url,
    neutralHost: r.neutral_host ?? neutralHostFor(hosts, r.id, r.name),
    linkHost: r.link_host,
    emailDomain: r.email_domain,
    emailFromName: r.email_from_name,
    layout: r.layout ?? DEFAULT_LAYOUT,
    paymentAccountId: r.payment_account_id,
    css: r.css ?? '',
    words: r.words ?? {},
    systemEmails: canonicalSystemEmails(r.system_emails),
    version: r.version === null ? 0 : Number(r.version),
    stored: r.version !== null,
  };
}

export function emailOf(b: Pick<BrandRow, 'emailDomain' | 'emailFromName' | 'neutralHost' | 'name'>): { domain: string; fromName: string; neutral: boolean } {
  return { domain: b.emailDomain ?? b.neutralHost, fromName: b.emailFromName ?? b.name, neutral: b.emailDomain === null };
}

export interface SystemSender {
  name: string;
  address: string;
  brand?: string;
  logoUrl?: string | null;
  colour?: string;
}

const MAIL_LOGO_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg']);

export async function systemSender(migrator: Pool, hosts: Pick<BrandHosts, 'neutralDomain'> & Partial<Pick<BrandHosts, 'imageOrigin' | 'key'>>, accountId: string, subAccountId: string | null, brandId?: string): Promise<SystemSender | null> {
  const { rows: found } = await migrator.query<DbRow>(
    `SELECT ${BRAND_COLUMNS} ${BRAND_FROM} AND s.deleted_at IS NULL
      WHERE b.account_id = $1
        AND b.id = coalesce($3::uuid, (SELECT brand_id FROM sub_accounts WHERE account_id = $1 AND id = $2),
                            (SELECT id FROM brands WHERE account_id = $1 ORDER BY is_default DESC, created_at, id LIMIT 1))`,
    [accountId, subAccountId, brandId ?? null],
  );
  const row = found[0];
  if (!row) return null;
  const brand = servedSettings(toRow(hosts, row));
  const email = emailOf(brand);
  if (!routable(email.domain)) return null;
  const logoUrl = brand.logo && MAIL_LOGO_TYPES.has(brand.logo.contentType) && hosts.key && hosts.imageOrigin ? imageLink({ ...hosts, key: hosts.key, imageOrigin: hosts.imageOrigin }, accountId, brand.id, 'logo') : null;
  return { name: email.fromName, address: `no-reply@${email.domain}`, brand: brand.name, logoUrl, colour: brand.colours.primary };
}

export async function listBrands(db: ClientBase, hosts: BrandHosts): Promise<BrandRow[]> {
  return (await rows<DbRow>(db, `${SELECT} AND p.available ORDER BY b.is_default DESC, b.created_at, b.id`)).map((r) => toRow(hosts, r));
}

export async function loadBrand(db: ClientBase, hosts: BrandHosts, id: string, lock = false): Promise<BrandRow> {
  const found = await one<DbRow>(db, `${SELECT} AND b.id = $1`, [id]);
  if (!found) throw notFound();
  if (!lock) return toRow(hosts, found);
  const row = toRow(hosts, found);
  if (!row.stored) {
    await db.query(
      `INSERT INTO brand_settings (account_id, brand_id, neutral_host) VALUES (tenancy.account_id(), $1, $2)
       ON CONFLICT (account_id, brand_id) DO NOTHING`,
      [id, row.neutralHost],
    );
  }
  await db.query('SELECT 1 FROM brands WHERE account_id = tenancy.account_id() AND id = $1 FOR UPDATE', [id]);
  const locked = await one<DbRow>(db, `${SELECT} AND b.id = $1`, [id]);
  if (!locked) throw notFound();
  return toRow(hosts, locked);
}

export function servedSettings(brand: BrandRow): BrandRow {
  return {
    ...brand,
    css: brand.fullBranding ? brand.css : '',
    words: brand.fullBranding ? brand.words : {},
    systemEmails: brand.fullBranding ? brand.systemEmails : {},
    emailDomain: brand.ownDomains ? brand.emailDomain : null,
    linkHost: brand.ownDomains ? brand.linkHost : null,
  };
}

export async function lookHere(db: ClientBase, hosts: BrandHosts, id: string): Promise<BrandRow> {
  const brand = await loadBrand(db, hosts, id);
  if (brand.available) return servedSettings(brand);
  const fallback = await one<DbRow>(db, `${SELECT} AND b.is_default`);
  if (!fallback) throw notFound();
  return { ...servedSettings(toRow(hosts, fallback)), neutralHost: brand.neutralHost };
}

export function stateOf(row: BrandState): BrandState {
  return {
    name: row.name,
    isDefault: row.isDefault,
    logo: row.logo,
    favicon: row.favicon,
    colours: row.colours,
    defaultLocale: row.defaultLocale,
    helpUrl: row.helpUrl,
    termsUrl: row.termsUrl,
    privacyUrl: row.privacyUrl,
    neutralHost: row.neutralHost,
    linkHost: row.linkHost,
    emailDomain: row.emailDomain,
    emailFromName: row.emailFromName,
    layout: row.layout,
    paymentAccountId: row.paymentAccountId,
    css: row.css,
    words: row.words,
    systemEmails: canonicalSystemEmails(row.systemEmails),
  };
}

export async function writeBrand(db: ClientBase, id: string, s: BrandState): Promise<number> {
  await db.query('UPDATE brands SET name = $2, is_default = $3 WHERE account_id = tenancy.account_id() AND id = $1', [id, s.name, s.isDefault]);
  const updated = await one<{ version: string }>(
    db,
    `UPDATE brand_settings SET logo = $2, favicon = $3, colours = $4, default_locale = $5, help_url = $6, neutral_host = $7, link_host = $8,
            email_domain = $9, email_from_name = $10, layout = $11, payment_account_id = $12, css = $13, words = $14, terms_url = $15, privacy_url = $16, system_emails = $17, deleted_at = NULL,
            version = version + 1
      WHERE account_id = tenancy.account_id() AND brand_id = $1 RETURNING version::text AS version`,
    [
      id,
      s.logo === null ? null : JSON.stringify(s.logo),
      s.favicon === null ? null : JSON.stringify(s.favicon),
      JSON.stringify(s.colours),
      s.defaultLocale,
      s.helpUrl,
      s.neutralHost,
      s.linkHost,
      s.emailDomain,
      s.emailFromName,
      JSON.stringify(s.layout),
      s.paymentAccountId,
      s.css,
      JSON.stringify(s.words),
      s.termsUrl,
      s.privacyUrl,
      JSON.stringify(canonicalSystemEmails(s.systemEmails)),
    ],
  );
  if (!updated) throw new Error(`brand ${id} has no settings row to write`);
  return Number(updated.version);
}

export async function insertBrand(db: ClientBase, id: string, s: BrandState): Promise<number> {
  await db.query('INSERT INTO brands (account_id, id, name, is_default) VALUES (tenancy.account_id(), $1, $2, $3)', [id, s.name, s.isDefault]);
  await db.query(
    `INSERT INTO brand_settings (account_id, brand_id, neutral_host) VALUES (tenancy.account_id(), $1, $2)
     ON CONFLICT (account_id, brand_id) DO NOTHING`,
    [id, s.neutralHost],
  );
  return writeBrand(db, id, s);
}

export async function removeBrand(db: ClientBase, id: string, path = 'id'): Promise<number> {
  const subs = await rows<{ name: string; trashed: boolean }>(
    db,
    'SELECT name, NOT tenancy.sub_account_live(account_id, id) AS trashed FROM sub_accounts WHERE account_id = tenancy.account_id() AND brand_id = $1 AND purged_at IS NULL ORDER BY name',
    [id],
  );
  if (subs.length) {
    throw invalid(
      path,
      `Move these Sub-accounts to another Brand first: ${subs.map((s) => (s.trashed ? `${s.name} (in the trash)` : s.name)).join(', ')}.${subs.some((s) => s.trashed) ? ' Restore one in the trash to move it, or delete the Brand once it is purged.' : ''}`,
    );
  }
  const live = await rows<{ host: string }>(db, 'SELECT host FROM brand_domains WHERE account_id = tenancy.account_id() AND brand_id = $1 AND removed_at IS NULL ORDER BY host', [id]);
  if (live.length) throw invalid(path, `Remove the Brand's domains first: ${live.map((d) => d.host).join(', ')}.`);
  const updated = await one<{ version: string }>(
    db,
    `UPDATE brand_settings SET deleted_at = now(), version = version + 1 WHERE account_id = tenancy.account_id() AND brand_id = $1 RETURNING version::text AS version`,
    [id],
  );
  return Number(updated?.version ?? 1);
}

export async function brandVersion(db: ClientBase, id: string): Promise<number | null> {
  const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM brand_settings WHERE account_id = tenancy.account_id() AND brand_id = $1 FOR UPDATE', [id]);
  return row ? Number(row.version) : null;
}

export function logBrand(context: ToolContext, id: string, before: { state: BrandState; version: number } | null, after: { state: BrandState | null; version: number }): void {
  if (after.state === null) {
    context.activity.change({ recordKind: BRAND_KIND, recordId: id, subAccountId: null, before: before ? json(before.state) : null, after: null, versionBefore: before?.version ?? null, versionAfter: after.version });
    return;
  }
  context.activity.change({
    recordKind: BRAND_KIND,
    recordId: id,
    subAccountId: null,
    before: before ? json(before.state) : null,
    after: json(after.state),
    versionBefore: before?.version ?? null,
    versionAfter: after.version,
  });
}

export function unchangedBrand(before: BrandState, after: BrandState): boolean {
  return JSON.stringify(stateOf(before)) === JSON.stringify(stateOf(after));
}

export async function domainsOf(db: ClientBase, brandIds: readonly string[]): Promise<Map<string, BrandDomainOut[]>> {
  const out = new Map<string, BrandDomainOut[]>();
  if (brandIds.length === 0) return out;
  const found = await rows<{ brand_id: string; host: string; purpose: BrandDomainOut['purpose']; status: BrandDomainOut['status']; token: string; certificate: BrandDomainOut['certificate'] }>(
    db,
    `SELECT brand_id, host, purpose, status, token, certificate FROM brand_serving_domains
      WHERE account_id = tenancy.account_id() AND brand_id = ANY ($1::uuid[]) AND removed_at IS NULL ORDER BY created_at, host`,
    [brandIds],
  );
  for (const d of found) {
    const list = out.get(d.brand_id) ?? [];
    list.push(domainOut(d));
    out.set(d.brand_id, list);
  }
  return out;
}

export function verificationName(host: string): string {
  return `_brand-verify.${host}`;
}

export async function requireLinkDomain(db: ClientBase, brandId: string, host: string, path: string): Promise<void> {
  const domain = await one<{ purpose: string; status: string; token: string }>(
    db,
    'SELECT purpose, status, token FROM brand_domains WHERE account_id = tenancy.account_id() AND brand_id = $1 AND host = $2 AND removed_at IS NULL',
    [brandId, host],
  );
  if (!domain || domain.purpose !== 'links') throw invalid(path, `${host} is not a link domain of this Brand; add it with purpose "links" first. The link domain is unchanged.`);
  if (domain.status !== 'verified') {
    throw invalid(path, `${host} has not passed its ownership check: add a TXT record named ${verificationName(host)} with the value ${domain.token}, then verify it. The link domain is unchanged.`);
  }
}

export function domainOut(d: { brand_id: string; host: string; purpose: BrandDomainOut['purpose']; status: BrandDomainOut['status']; token: string; certificate: BrandDomainOut['certificate'] }): BrandDomainOut {
  return { brandId: d.brand_id, host: d.host, purpose: d.purpose, status: d.status, verification: { type: 'TXT', name: verificationName(d.host), value: d.token }, certificate: d.certificate };
}

async function subAccountsOf(db: ClientBase, brandIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (brandIds.length === 0) return out;
  const found = await rows<{ brand_id: string; id: string }>(
    db,
    'SELECT brand_id, id FROM sub_accounts WHERE account_id = tenancy.account_id() AND brand_id = ANY ($1::uuid[]) ORDER BY name, id',
    [brandIds],
  );
  for (const s of found) out.set(s.brand_id, [...(out.get(s.brand_id) ?? []), s.id]);
  return out;
}

export function imageLink(hosts: BrandHosts, accountId: string, brandId: string, which: 'logo' | 'favicon'): string {
  return `${hosts.imageOrigin}/brand-images/${signClaims(hosts.key, { a: accountId, b: brandId, w: which })}`;
}

export function readImageLink(hosts: BrandHosts, token: string): { a: string; b: string; w: 'logo' | 'favicon' } | null {
  const claims = readClaims(hosts.key, token)?.claims as { a?: unknown; b?: unknown; w?: unknown } | null | undefined;
  if (typeof claims !== 'object' || claims === null || typeof claims.a !== 'string' || typeof claims.b !== 'string') return null;
  if (claims.w !== 'logo' && claims.w !== 'favicon') return null;
  return { a: claims.a, b: claims.b, w: claims.w };
}

export async function brandsOut(db: ClientBase, hosts: BrandHosts, accountId: string, brands: readonly BrandRow[]): Promise<BrandOut[]> {
  const ids = brands.map((b) => b.id);
  const domains = await domainsOf(db, ids);
  const subs = await subAccountsOf(db, ids);
  return brands.map((stored) => {
    const b = servedSettings(stored);
    const own = domains.get(b.id) ?? [];
    const app = own.find((d) => d.purpose === 'app' && d.status === 'verified');
    return {
      id: b.id,
      name: b.name,
      isDefault: b.isDefault,
      logoUrl: b.logo ? imageLink(hosts, accountId, b.id, 'logo') : null,
      faviconUrl: b.favicon ? imageLink(hosts, accountId, b.id, 'favicon') : null,
      colours: b.colours,
      defaultLocale: b.defaultLocale,
      helpUrl: b.helpUrl,
      termsUrl: b.termsUrl,
      privacyUrl: b.privacyUrl,
      appHost: app?.host ?? b.neutralHost,
      domains: own,
      linkHost: b.linkHost ?? b.neutralHost,
      email: emailOf(b),
      layout: b.layout,
      paymentAccountId: b.paymentAccountId,
      subAccountIds: subs.get(b.id) ?? [],
      css: b.css,
      words: b.words,
      createdAt: b.createdAt.toISOString(),
    };
  });
}

export async function brandOut(db: ClientBase, hosts: BrandHosts, accountId: string, brand: BrandRow): Promise<BrandOut> {
  const [out] = await brandsOut(db, hosts, accountId, [brand]);
  if (!out) throw new Error('a Brand went missing while it was written');
  return out;
}

export function requireAccountScope(context: ToolContext, what = 'Brands are managed by the Account'): void {
  if (context.tenant.subAccountId !== null) throw forbidden(`${what}, not from a Sub-account; switch to the Account to change it.`);
}

export async function nameTaken(db: ClientBase, name: string, except: string | null): Promise<boolean> {
  return (
    (await one(
      db,
      `SELECT 1 FROM brands b WHERE b.account_id = tenancy.account_id() AND lower(b.name) = lower($1) AND ($2::uuid IS NULL OR b.id <> $2)
          AND NOT EXISTS (SELECT 1 FROM brand_settings s WHERE s.account_id = b.account_id AND s.brand_id = b.id AND s.deleted_at IS NOT NULL)`,
      [name, except],
    )) !== undefined
  );
}

export function brandUndoTarget(): RecordUndoTarget {
  return {
    account: { module: 'brands', action: 'manage-settings' },
    includes: [ACCOUNT_PLAN_LIMIT],
    async lockVersion(db, _place, id) {
      return brandVersion(db, id);
    },
    async restore(db, _place, id, state) {
      if (state === null) return { version: await removeBrand(db, id, 'entryId') };
      const s: BrandState = { termsUrl: null, privacyUrl: null, systemEmails: {}, ...(state as Partial<BrandState>) } as BrandState;
      if (await nameTaken(db, s.name, id)) throw invalid('entryId', `Another Brand is named ${s.name} now; rename it first.`);
      await db.query(
        `INSERT INTO brand_settings (account_id, brand_id, neutral_host) VALUES (tenancy.account_id(), $1, $2) ON CONFLICT (account_id, brand_id) DO NOTHING`,
        [id, s.neutralHost],
      );
      return { version: await writeBrand(db, id, s) };
    },
    async describe(db, _place, id) {
      const found = await one<{ name: string }>(db, 'SELECT name FROM brands WHERE account_id = tenancy.account_id() AND id = $1', [id]);
      return found ? `the Brand is named ${found.name}` : 'the Brand was deleted';
    },
    async afterUndo(context, _place, items) {
      const db = context.db as ClientBase;
      for (const { recordId, was } of items) {
        const now = await one<DbRow>(db, `${SELECT} AND b.id = $1`, [recordId]);
        if (!now) continue;
        const before = was as Partial<BrandState> | null;
        const emails = canonicalSystemEmails(now.system_emails);
        const addsLook = (!now.is_default && !before)
          || (now.css && now.css !== before?.css)
          || Object.entries(now.words ?? {}).some(([locale, words]) =>
            Object.entries(words).some(([key, value]) => value !== before?.words?.[locale]?.[key]))
          || SYSTEM_EMAIL_KINDS.some((kind) => {
            const next = emails[kind];
            const previous = before?.systemEmails?.[kind];
            return (next?.subject !== undefined && next.subject !== previous?.subject)
              || (next?.body !== undefined && next.body !== previous?.body);
          });
        if (addsLook) await requireAccountPlanFeature(context, 'branding', 'entryId');
        if ((now.email_domain && now.email_domain !== before?.emailDomain) || (now.link_host && now.link_host !== before?.linkHost)) {
          await requireAccountPlanFeature(context, 'brand-domains', 'entryId');
        }
        if (now.link_host) await requireLinkDomain(db, recordId, now.link_host, 'entryId');
      }
    },
  };
}

export { changed };
