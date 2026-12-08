// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { LinkHost } from '@mados/shared';
import { linkOrigin } from '@mados/shared';
import type { Runtime } from '@mados/tools';
import { isbot } from 'isbot';
import type { Pool } from 'pg';
import { JOIN_PATH, REF_PATH } from './store.ts';

export const CLICK_TOOL = 'affiliates.clicks.record';

const TOKEN = /^[A-Za-z0-9_-]{22,64}$/;
const HEADERS = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow', 'x-content-type-options': 'nosniff' };

function page(status: number, text: string): Response {
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${status === 404 ? 'Not found' : 'No longer available'}</title>` +
      `<style>body{font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;line-height:1.5}</style></head><body><p>${text}</p></body></html>`,
    { status, headers: { ...HEADERS, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" } },
  );
}

export interface ReferralServiceOptions {
  migrator: Pool;
  runtime: () => Runtime;
  linkHost: LinkHost | null;
  fallbackOrigin: string;
  hostOf?: (request: Request) => string;
  addressOf?: (request: Request) => string | null;
}

export interface ReferralService {
  readonly paths: readonly string[];
  fetch(request: Request): Promise<Response>;
}

export function referralService(options: ReferralServiceOptions): ReferralService {
  const hostOf = options.hostOf ?? ((request: Request) => new URL(request.url).host.toLowerCase());
  return {
    paths: [REF_PATH, JOIN_PATH],
    async fetch(request) {
      const url = new URL(request.url);
      const via = url.pathname.startsWith(REF_PATH) ? 'ref' : url.pathname.startsWith(JOIN_PATH) ? 'join' : null;
      if (via === null) return page(404, 'This link does not lead anywhere.');
      const token = url.pathname.slice((via === 'ref' ? REF_PATH : JOIN_PATH).length).replace(/\/$/, '');
      if (!TOKEN.test(token)) return page(404, 'This link does not lead anywhere.');
      const { rows } = await options.migrator.query<{ sub_account_id: string; account_id: string; id: string }>(
        'SELECT sub_account_id, account_id, id FROM affiliates WHERE ref_token = $1 AND deleted_at IS NULL',
        [token],
      );
      const affiliate = rows[0];
      if (!affiliate) return page(404, 'This link does not lead anywhere.');
      const place = { subAccountId: affiliate.sub_account_id, accountId: affiliate.account_id };
      if (hostOf(request) !== new URL(await linkOrigin(options.linkHost, place, options.fallbackOrigin)).host) return page(404, 'This link does not lead anywhere.');
      const address = options.addressOf ? options.addressOf(request) : null;
      const result = await options.runtime().run(
        CLICK_TOOL,
        { affiliateId: affiliate.id, via, scanner: isbot(request.headers.get('user-agent') ?? '') },
        {
          tenant: { accountId: affiliate.account_id, subAccountId: affiliate.sub_account_id, principal: { kind: 'system', id: 'affiliates.service' }, permissionVersion: 1 },
          surface: 'rest',
          ...(address === null ? {} : { clientAddress: address }),
        },
      );
      if (!result.ok) return page(404, 'This link does not lead anywhere.');
      const out = result.data as { landingUrl: string | null; live: boolean };
      if (out.landingUrl === null) return page(out.live ? 404 : 410, out.live ? 'This link does not lead anywhere yet.' : 'This link is no longer available.');
      const to = new URL(out.landingUrl);
      to.searchParams.set(via === 'ref' ? 'ref' : 'recruiter', token);
      return new Response(null, { status: 302, headers: { ...HEADERS, location: to.toString() } });
    },
  };
}
