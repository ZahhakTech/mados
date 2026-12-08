// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { json, notFound, one, type Place, type RecordUndoTarget } from '@mados/record-core';
import { appLink, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';

export const PORTAL_LINE = 'membership-portal';
export const PORTAL_TOKEN = 'memberships.portal';

export const PARTS = ['courses', 'communities', 'pages', 'events', 'invoices', 'files', 'bookings', 'tickets', 'catalogue'] as const;
export type Part = (typeof PARTS)[number];

const Email = z.object({ subject: z.string().max(200), body: z.string().max(20_000) });

export const DEFAULT_EMAILS = {
  invite: {
    subject: 'You are invited to {{ portal.name }}',
    body: 'Hi {{ contact.first_name }},\n\nYou have been invited to {{ portal.name }}. Open this link to set your password and sign in. It works once and for 7 days:\n\n{{ link }}',
  },
  signIn: {
    subject: 'Your sign-in link for {{ portal.name }}',
    body: 'Hi {{ contact.first_name }},\n\nOpen this link to sign in to {{ portal.name }}. It works once and for 15 minutes:\n\n{{ link }}',
  },
} as const;

export const Settings = z.object({
  enabled: z.boolean().default(false),
  name: z.string().max(120).nullable().default(null),
  parts: z
    .object(Object.fromEntries(PARTS.map((p) => [p, z.boolean().default(true)])) as Record<Part, z.ZodDefault<z.ZodBoolean>>)
    .default(Object.fromEntries(PARTS.map((p) => [p, true])) as Record<Part, boolean>),
  emails: z.object({ invite: Email.default(DEFAULT_EMAILS.invite), signIn: Email.default(DEFAULT_EMAILS.signIn) }).default(DEFAULT_EMAILS),
  domain: z.string().nullable().default(null),
  membersMayCancel: z.boolean().default(false),
  uploads: z.object({ folderId: z.uuid().nullable().default(null), limitMb: z.number().int().min(1).max(500).default(25) }).default({ folderId: null, limitMb: 25 }),
  calendarIds: z.array(z.uuid()).default([]),
  assistantAgentId: z.uuid().nullable().default(null),
  assistantChannelAccountId: z.uuid().nullable().default(null),
  assistantWidgetKey: z.string().nullable().default(null),
  homePageId: z.uuid().nullable().default(null),
});
export type PortalSettings = z.output<typeof Settings>;

export interface PortalRow {
  id: string;
  slug: string;
  settings: unknown;
  published: boolean;
  published_at: Date | null;
  version: string;
}

export interface Portal {
  id: string;
  slug: string;
  settings: PortalSettings;
  published: boolean;
  publishedAt: Date | null;
  version: number;
}

const portalOf = (row: PortalRow): Portal => ({
  id: row.id,
  slug: row.slug,
  settings: Settings.parse(row.settings ?? {}),
  published: row.published,
  publishedAt: row.published_at,
  version: Number(row.version),
});

export async function portalOfPlace(db: ClientBase, place: Place, lock = false): Promise<Portal> {
  const row = await one<PortalRow>(db, `SELECT id, slug, settings, published, published_at, version FROM membership_portals WHERE sub_account_id = $1 AND account_id = $2 ${lock ? 'FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
  ]);
  if (!row) throw notFound();
  return portalOf(row);
}

export async function portalBySlug(db: ClientBase, place: Place, slug: string): Promise<Portal> {
  const row = await one<PortalRow>(db, 'SELECT id, slug, settings, published, published_at, version FROM membership_portals WHERE sub_account_id = $1 AND account_id = $2 AND slug = $3', [
    place.subAccountId,
    place.accountId,
    slug,
  ]);
  if (!row) throw notFound();
  return portalOf(row);
}

export function partOn(portal: Portal, part: Part): boolean {
  return portal.settings.enabled && portal.published && portal.settings.parts[part];
}

export async function writePortal(db: ClientBase, place: Place, id: string, next: { settings: PortalSettings; published: boolean; publishedAt: Date | null }): Promise<Portal> {
  const row = await one<PortalRow>(
    db,
    `UPDATE membership_portals SET settings = $4::jsonb, published = $5, published_at = $6, version = version + 1
      WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING id, slug, settings, published, published_at, version`,
    [place.subAccountId, place.accountId, id, JSON.stringify(next.settings), next.published, next.publishedAt],
  );
  if (!row) throw notFound();
  return portalOf(row);
}

const portalState = (p: Portal) => ({ settings: p.settings, published: p.published, publishedAt: p.publishedAt === null ? null : p.publishedAt.toISOString() });

export function logPortal(context: ToolContext, before: Portal, after: Portal): void {
  context.activity.change({
    recordKind: PORTAL_LINE,
    recordId: after.id,
    before: json(portalState(before)),
    after: json(portalState(after)),
    versionBefore: before.version,
    versionAfter: after.version,
  });
}

export const portalUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const row = await one<{ version: string }>(db, 'SELECT version FROM membership_portals WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
    return row ? Number(row.version) : null;
  },
  async restore(db, place, id, state) {
    const s = (state ?? {}) as { settings?: unknown; published?: unknown; publishedAt?: unknown };
    const portal = await writePortal(db, place, id, {
      settings: Settings.parse(s.settings ?? {}),
      published: s.published === true,
      publishedAt: typeof s.publishedAt === 'string' ? new Date(s.publishedAt) : null,
    });
    return { version: portal.version };
  },
  async describe(db, place) {
    const p = await portalOfPlace(db, place);
    return `the portal is now ${p.settings.enabled ? 'on' : 'off'} and ${p.published ? 'published' : 'unpublished'}`;
  },
};

export async function brandPortalHost(context: ToolContext): Promise<string | null> {
  const theme = await context.tools.call('brands.theme.get', {});
  if (!theme.ok) return null;
  const data = theme.data as { portalHost?: unknown; appHost?: unknown };
  const host = typeof data.portalHost === 'string' && data.portalHost !== '' ? data.portalHost : data.appHost;
  return typeof host === 'string' && host !== '' ? host : null;
}

export const PORTAL_URL_CALLS = ['brands.theme.get', 'sites.domains.list'] as const;

export async function domainVerified(context: ToolContext, domain: string): Promise<boolean> {
  const listed = await context.tools.call('sites.domains.list', { purpose: 'portal' });
  if (!listed.ok) return false;
  const domains = ((listed.data as { domains?: unknown }).domains ?? []) as { host?: unknown; status?: unknown }[];
  return domains.some((d) => d.host === domain && d.status === 'verified');
}

export async function portalUrl(context: ToolContext, portal: Portal): Promise<string | null> {
  if (portal.settings.domain !== null && (await domainVerified(context, portal.settings.domain))) return appLink(portal.settings.domain, `/portal/${portal.slug}`);
  const host = await brandPortalHost(context);
  return host === null ? null : appLink(host, `/portal/${portal.slug}`);
}
