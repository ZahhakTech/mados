// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Runtime } from '@mados/tools';
import type { Pool } from 'pg';
import type * as z from 'zod';
import { AUDIT_PATH, PAGE_TOOL, type SharedAudit } from './tools/audits.ts';

const TOKEN = /^[A-Za-z0-9_-]{22,64}$/;
const HEADERS = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow', 'x-content-type-options': 'nosniff' };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(status: number, title: string, body: string): Response {
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>` +
      `<style>body{font-family:system-ui,sans-serif;max-width:44rem;margin:2rem auto;padding:0 1rem;line-height:1.5}h2{margin-top:2rem}.score{font-weight:600}</style></head><body>${body}</body></html>`,
    { status, headers: { ...HEADERS, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" } },
  );
}

const AREA_TITLES: Record<string, string> = { website: 'Website', reviews: 'Reviews', listings: 'Listings', social: 'Social media', ads: 'Ads', 'ai-answers': 'AI assistants' };

function report(audit: z.output<typeof SharedAudit>): Response {
  const sections = audit.sections
    .map(
      (s) =>
        `<h2>${esc(AREA_TITLES[s.area] ?? s.area)} <span class="score">${s.score}/100</span></h2>` +
        (s.findings.length ? `<ul>${s.findings.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : '') +
        (s.fixes.length ? `<p>What to fix:</p><ul>${s.fixes.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''),
    )
    .join('');
  const by = audit.brandName ? `<p>Prepared by ${esc(audit.brandName)}</p>` : '';
  return page(200, `Marketing audit: ${audit.businessName}`, `<h1>Marketing audit: ${esc(audit.businessName)}</h1>${by}<p class="score">Overall score: ${audit.score}/100</p>${sections}`);
}

const none = () => page(404, 'Not found', '<p>This audit is not available.</p>');

export interface AuditService {
  readonly paths: readonly string[];
  fetch(request: Request): Promise<Response>;
}

export function auditService(options: { migrator: Pool; runtime: () => Runtime; hostOf?: (request: Request) => string }): AuditService {
  const hostOf = options.hostOf ?? ((request: Request) => new URL(request.url).host.toLowerCase());
  return {
    paths: [AUDIT_PATH],
    async fetch(request) {
      const token = new URL(request.url).pathname.slice(AUDIT_PATH.length).replace(/\/$/, '');
      if (!TOKEN.test(token)) return none();
      const { rows } = await options.migrator.query<{ sub_account_id: string; account_id: string; share_host: string | null }>(
        'SELECT sub_account_id, account_id, share_host FROM prospect_audits WHERE share_token = $1',
        [token],
      );
      const audit = rows[0];
      if (!audit || audit.share_host === null || audit.share_host !== hostOf(request)) return none();
      const result = await options.runtime().run(PAGE_TOOL, { audit: token }, {
        tenant: { accountId: audit.account_id, subAccountId: audit.sub_account_id, principal: { kind: 'system', id: 'prospects.audit-page' }, permissionVersion: 1 },
        surface: 'rest',
      });
      if (!result.ok) return none();
      return report(result.data as z.output<typeof SharedAudit>);
    },
  };
}
