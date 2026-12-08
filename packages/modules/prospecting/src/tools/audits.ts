// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { addPublicToken, removePublicToken } from '@mados/db';
import { EXAMPLE_ID, Id, dbOf, invalid, kept, notFound, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { linkOrigin, type LinkHost } from '@mados/shared';
import { ToolError, estimateAt, recordUsage, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import { randomBytes } from 'node:crypto';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { AUDIT_AREAS, type ProspectData } from '../provider.ts';
import { KIND, MODULE } from '../store.ts';
import { visibleProspect } from './prospects.ts';

export const AUDIT_ITEM = 'prospects.audit';
export const AUDIT_KIND = 'prospect-audit';
export const AUDIT_TOKEN_KIND = 'prospects.audit';
export const AUDIT_PATH = '/audit/';
export const PAGE_TOOL = 'prospects.audits.page';

const Section = z.object({ area: z.enum(AUDIT_AREAS), score: z.number().int(), findings: z.array(z.string()), fixes: z.array(z.string()) });

export const Audit = z.object({
  id: Id,
  prospectId: Id,
  businessName: z.string(),
  website: z.string().nullable(),
  score: z.number().int(),
  sections: z.array(Section),
  shareUrl: z.string().nullable(),
  createdAt: z.string(),
});

interface AuditRow {
  id: string;
  prospect_id: string;
  business_name: string;
  website: string | null;
  score: number;
  sections: z.output<typeof Section>[];
  share_token: string | null;
  share_host: string | null;
  created_at: Date;
  version: string;
}

const AUDIT = 'SELECT id, prospect_id, business_name, website, score, sections, share_token, share_host, created_at, version::text AS version FROM prospect_audits';

async function loadAudit(db: ClientBase, place: Place, id: string, lock = false): Promise<AuditRow | null> {
  return (await one<AuditRow>(db, `${AUDIT} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`, [place.subAccountId, place.accountId, id])) ?? null;
}

function auditOut(row: AuditRow): z.input<typeof Audit> {
  return {
    id: row.id,
    prospectId: row.prospect_id,
    businessName: row.business_name,
    website: row.website,
    score: row.score,
    sections: row.sections,
    shareUrl: row.share_token !== null && row.share_host !== null ? `https://${row.share_host}${AUDIT_PATH}${row.share_token}` : null,
    createdAt: row.created_at.toISOString(),
  };
}

async function visibleAudit(context: ToolContext, id: string, lock = false): Promise<AuditRow> {
  const row = await loadAudit(dbOf(context), placeOf(context.tenant), id, lock);
  if (!row) throw notFound();
  await visibleProspect(context, row.prospect_id);
  return row;
}

function logAudit(context: ToolContext, row: AuditRow, before: { shared: boolean } | null, after: { shared: boolean }): void {
  const value = (shared: boolean) => ({ prospectId: row.prospect_id, businessName: row.business_name, score: row.score, shared });
  context.activity.change({
    recordKind: AUDIT_KIND,
    recordId: row.id,
    before: before === null ? null : value(before.shared),
    after: value(after.shared),
    versionBefore: before === null ? null : Number(row.version),
    versionAfter: before === null ? 1 : Number(row.version) + 1,
  });
}

export interface AuditDeps {
  linkHost: LinkHost | null;
  fallbackOrigin: string;
  brandName: (accountId: string, subAccountId: string) => Promise<string | null>;
}

export const SharedAudit = z.object({ businessName: z.string(), website: z.string().nullable(), score: z.number().int(), sections: z.array(Section), brandName: z.string().nullable(), createdAt: z.string() });

export function auditTools(provider: ProspectData | null, deps: AuditDeps): AnyTool[] {
  const run = recordTool({
    name: 'prospects.audits.run',
    title: "Run a marketing audit for a prospect",
    description:
      "Runs a marketing audit of a prospect's business and website: website checks, reviews, listings, social and ad presence, and how AI assistants describe it, each area scored 0 to 100 with plain fixes, and an overall score. The audit is kept on the prospect and charged to the Wallet; nothing is charged when the business is not found or the data provider cannot answer.",
    input: z.object({ prospectId: Id }),
    output: Audit,
    tables: ['prospect_audits'],
    actionClass: 'irreversible',
    undo: { none: 'An audit was made and charged; it stays on the prospect.' },
    permission: { module: MODULE, action: 'create' },
    spends: {
      estimate: (_input, price) => estimateAt(price, [[AUDIT_ITEM, 1]], { amountMicros: 0, currency: 'USD', description: 'One marketing audit' }),
      reserve: () => ({ item: AUDIT_ITEM, units: 1 }),
    },
    examples: [{ prospectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const prospect = await visibleProspect(context, input.prospectId);
      if (provider === null) throw invalid('prospectId', 'The data provider is unavailable: none is connected to this server.');
      const business = { name: prospect.name, website: prospect.website, city: prospect.city, ref: prospect.source.provider === provider.name ? prospect.source.ref : null };
      const answer = await context.outside(() => provider.audit(business), { again: 'reads' });
      if (!answer.ok) throw invalid('prospectId', `The data provider is unavailable: ${answer.reason}`);
      if (!answer.found) {
        const where = [prospect.website, prospect.city].filter((v): v is string => v !== null).join(', ');
        throw new ToolError({ code: 'not_found', message: `The data provider found no business named ${prospect.name}${where ? ` (${where})` : ''}; nothing was charged.` });
      }
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const sections = AUDIT_AREAS.map((area) => {
        const found = answer.areas.find((a) => a.area === area);
        return { area, score: Math.max(0, Math.min(100, Math.round(found?.score ?? 0))), findings: found?.findings ?? [], fixes: found?.fixes ?? [] };
      });
      const score = Math.round(sections.reduce((sum, s) => sum + s.score, 0) / sections.length);
      const id = uuidv7();
      await db.query(
        'INSERT INTO prospect_audits (sub_account_id, account_id, id, prospect_id, business_name, website, score, sections, provider, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
        [place.subAccountId, place.accountId, id, prospect.id, answer.name, answer.website ?? prospect.website, score, JSON.stringify(sections), provider.name, new Date(context.now())],
      );
      const row = await loadAudit(db, place, id);
      if (!row) throw new Error(`audit ${id} vanished as it was made`);
      logAudit(context, row, null, { shared: false });
      context.activity.event({ type: 'prospects.audit.run', schemaVersion: 1, recordKind: KIND, recordId: prospect.id, data: { auditId: id, prospectId: prospect.id, score } });
      recordUsage(context.activity, {
        key: `prospecting:audit:${id}`,
        item: AUDIT_ITEM,
        quantity: 1,
        ...(context.reservation?.status === 'reserved' ? { reservationId: context.reservation.id } : {}),
      });
      return auditOut(row);
    },
  });

  const get = recordTool({
    name: 'prospects.audits.get',
    title: 'Read a prospect audit',
    description: "An audit of a prospect's business: each area's score, findings and fixes, the overall score, and its share link while it is shared.",
    input: z.object({ id: Id }),
    output: Audit,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => auditOut(await visibleAudit(context, input.id)),
  });

  const list = recordTool({
    name: 'prospects.audits.list',
    title: "List a prospect's audits",
    description: 'The audits run for a prospect, newest first.',
    input: z.object({ prospectId: Id }),
    output: z.object({ audits: z.array(Audit) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ prospectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      await visibleProspect(context, input.prospectId);
      const place = placeOf(context.tenant);
      const found = await rows<AuditRow>(dbOf(context), `${AUDIT} WHERE sub_account_id = $1 AND account_id = $2 AND prospect_id = $3 ORDER BY created_at DESC, id DESC LIMIT 100`, [place.subAccountId, place.accountId, input.prospectId]);
      return { audits: found.map(auditOut) };
    },
  });

  const share = recordTool({
    name: 'prospects.audits.share',
    title: 'Share a prospect audit',
    description:
      "Shares an audit by a link anyone holding it may open without signing in, on the Brand's link domain or a custom domain connected to this Sub-account (domain). It shows the report and the Brand's name, nothing else. Shared already on that domain, the same link is answered; revoke it to end it.",
    input: z.object({ id: Id, domain: z.string().trim().toLowerCase().min(3).max(253).optional() }),
    output: z.object({ url: z.string() }),
    tables: ['prospect_audits'],
    actionClass: 'irreversible',
    undo: { none: 'Revoke the link to end it.' },
    permission: { module: MODULE, action: 'edit' },
    includes: ['sites.domains.list'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await visibleAudit(context, input.id, true);
      const brandHost = new URL(await linkOrigin(deps.linkHost, place, deps.fallbackOrigin)).host;
      let host = brandHost;
      if (input.domain !== undefined && input.domain !== brandHost) {
        const listed = await context.tools.call('sites.domains.list', {});
        const domains = listed.ok ? (listed.data as { domains: { host: string; status: string }[] }).domains : [];
        if (!domains.some((d) => d.host.toLowerCase() === input.domain && d.status === 'verified')) {
          throw invalid('domain', `${input.domain} is neither the Brand's link domain nor a custom domain connected to this Sub-account.`);
        }
        host = input.domain;
      }
      if (row.share_token !== null && row.share_host === host) return kept(context, { url: `https://${host}${AUDIT_PATH}${row.share_token}` });
      if (row.share_token !== null) await removePublicToken(db, { kind: AUDIT_TOKEN_KIND, value: row.share_token });
      const token = randomBytes(18).toString('base64url');
      await addPublicToken(db, { kind: AUDIT_TOKEN_KIND, value: token });
      await db.query('UPDATE prospect_audits SET share_token = $4, share_host = $5, shared_at = $6, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        row.id,
        token,
        host,
        new Date(context.now()),
      ]);
      logAudit(context, row, { shared: row.share_token !== null }, { shared: true });
      return { url: `https://${host}${AUDIT_PATH}${token}` };
    },
  });

  const revoke = recordTool({
    name: 'prospects.audits.revoke',
    title: "Revoke a prospect audit's link",
    description: "Ends an audit's share link at once: whoever opens it sees no report. Sharing again makes a new link.",
    input: z.object({ id: Id }),
    output: Audit,
    tables: ['prospect_audits'],
    actionClass: 'irreversible',
    undo: { none: 'Share the audit again for a new link.' },
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await visibleAudit(context, input.id, true);
      if (row.share_token === null) return kept(context, auditOut(row));
      await removePublicToken(db, { kind: AUDIT_TOKEN_KIND, value: row.share_token });
      await db.query('UPDATE prospect_audits SET share_token = NULL, share_host = NULL, shared_at = NULL, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.id]);
      logAudit(context, row, { shared: true }, { shared: false });
      const fresh = await loadAudit(db, place, row.id);
      if (!fresh) throw new Error(`audit ${row.id} vanished during the call`);
      return auditOut(fresh);
    },
  });

  const shared = async (token: string, context: ToolContext): Promise<z.input<typeof SharedAudit>> => {
    const place = placeOf(context.tenant);
    const row = await one<AuditRow>(dbOf(context), `${AUDIT} WHERE sub_account_id = $1 AND account_id = $2 AND share_token = $3`, [place.subAccountId, place.accountId, token]);
    if (!row) throw notFound();
    return { businessName: row.business_name, website: row.website, score: row.score, sections: row.sections, brandName: await deps.brandName(place.accountId, place.subAccountId), createdAt: row.created_at.toISOString() };
  };

  const open = recordTool({
    name: 'prospects.audits.open',
    title: 'Open a shared audit',
    description: "A visitor holding a shared audit's link reads the report and the Brand's name, nothing else. A revoked link is not found.",
    input: z.object({ audit: z.string().min(22).max(64) }),
    output: SharedAudit,
    tables: [],
    actionClass: 'read',
    principals: ['visitor'],
    permission: { module: MODULE, action: 'view' },
    visitor: { token: (input) => ({ kind: AUDIT_TOKEN_KIND, value: input.audit }) },
    examples: [{ audit: 'AbCdEfGhIjKlMnOpQrStUvWx' }],
    handler: async (input, context) => shared(input.audit, context),
  });

  const page = recordTool({
    name: 'prospects.audits.page',
    title: "Show a shared audit's page",
    description: "The platform's own job, run by the audit page service for each opening of a shared audit's link on the host the link names: the report and the Brand's name. A revoked link is not found.",
    input: z.object({ audit: z.string().min(22).max(64) }),
    output: SharedAudit,
    tables: [],
    actionClass: 'read',
    principals: ['system'],
    permission: { module: MODULE, action: 'view' },
    examples: [{ audit: 'AbCdEfGhIjKlMnOpQrStUvWx' }],
    handler: async (input, context) => shared(input.audit, context),
  });

  return [run, get, list, share, revoke, open, page];
}
