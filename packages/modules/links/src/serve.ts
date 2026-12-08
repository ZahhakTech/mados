// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { LinkHost } from '@mados/shared';
import type { Runtime } from '@mados/tools';
import type { Pool } from 'pg';
import { contactOfKey } from './contacts.ts';
import { CARD_PATH, CLICK_PATH, GONE_PATH, SCAN_PATH, hostNow } from './store.ts';
import { NOWHERE, openerOf, type VisitorPlace } from './visits.ts';

export const RECORD_TOOL = 'links.hits.record';
export const CARD_TOOL = 'links.cards.open';

const BASE_HEADERS = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow', 'x-content-type-options': 'nosniff' };
const CODE = /^[A-Za-z0-9]{6,16}$/;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(status: number, title: string, body: string): Response {
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>` +
      `<style>body{font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;line-height:1.5}a{color:inherit}</style></head><body>${body}</body></html>`,
    { status, headers: { ...BASE_HEADERS, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" } },
  );
}

const notFound = () => page(404, 'Not found', '<p>This link does not lead anywhere.</p>');
const gone = () => page(410, 'No longer available', '<p>This link is no longer available.</p>');

function cardPage(shown: Record<string, string>, vcfUrl: string): Response {
  const lines: string[] = [];
  if (shown['name']) lines.push(`<h1>${esc(shown['name'])}</h1>`);
  if (shown['title']) lines.push(`<p>${esc(shown['title'])}</p>`);
  if (shown['phone']) lines.push(`<p><a href="tel:${esc(shown['phone'])}">${esc(shown['phone'])}</a></p>`);
  if (shown['email']) lines.push(`<p><a href="mailto:${esc(shown['email'])}">${esc(shown['email'])}</a></p>`);
  if (shown['website']) lines.push(`<p><a href="${esc(shown['website'])}" rel="noopener nofollow">${esc(shown['website'])}</a></p>`);
  if (shown['address']) lines.push(`<p>${esc(shown['address'])}</p>`);
  lines.push(`<p><a href="${esc(vcfUrl)}">Save contact</a></p>`);
  return page(200, shown['name'] ?? 'Business card', lines.join(''));
}

export interface LinkServiceOptions {
  migrator: Pool;
  runtime: () => Runtime;
  linkHost: LinkHost | null;
  fallbackOrigin: string;
  key: Buffer | null;
  hostOf?: (request: Request) => string;
  visitor?: (request: Request) => VisitorPlace;
}

export interface LinkService {
  readonly paths: readonly string[];
  fetch(request: Request): Promise<Response>;
}

export function linkService(options: LinkServiceOptions): LinkService {
  const hostOf = options.hostOf ?? ((request: Request) => new URL(request.url).host.toLowerCase());

  async function linkAt(code: string, host: string) {
    const { rows } = await options.migrator.query<{ sub_account_id: string; account_id: string; id: string; host: string; kind: string }>(
      'SELECT sub_account_id, account_id, id, host, kind FROM links WHERE code = $1',
      [code],
    );
    const link = rows[0];
    if (!link) return null;
    if (host !== link.host && host !== (await hostNow(options.linkHost, { subAccountId: link.sub_account_id, accountId: link.account_id }, options.fallbackOrigin))) return null;
    return link;
  }

  const asPlatform = (link: { account_id: string; sub_account_id: string }, from: VisitorPlace) => ({
    tenant: { accountId: link.account_id, subAccountId: link.sub_account_id, principal: { kind: 'system' as const, id: 'links.service' }, permissionVersion: 1 },
    surface: 'rest' as const,
    ...(from.address === null ? {} : { clientAddress: from.address }),
  });

  return {
    paths: [CLICK_PATH, SCAN_PATH, CARD_PATH, GONE_PATH],
    async fetch(request) {
      const url = new URL(request.url);
      const host = hostOf(request);
      const from = options.visitor ? options.visitor(request) : NOWHERE;
      const opener = openerOf(request.headers.get('user-agent'));
      if (url.pathname.startsWith(GONE_PATH)) return gone();

      if (url.pathname.startsWith(CARD_PATH)) {
        const rest = url.pathname.slice(CARD_PATH.length);
        const vcf = rest.endsWith('.vcf');
        const code = vcf ? rest.slice(0, -4) : rest.replace(/\/$/, '');
        if (!CODE.test(code)) return notFound();
        const link = await linkAt(code, host);
        if (!link || link.kind !== 'card') return notFound();
        const result = await options.runtime().run(CARD_TOOL, { linkId: link.id, as: vcf ? 'vcf' : 'page', scanner: opener.scanner, device: opener.device }, asPlatform(link, from));
        if (!result.ok) return notFound();
        const out = result.data as { live: boolean; shown: Record<string, string>; vcard: string | null };
        if (!out.live) return page(410, 'No longer available', '<p>This card is no longer available.</p>');
        if (vcf) {
          const file = (out.shown['name'] ?? 'contact').replace(/[^A-Za-z0-9 _-]/g, '').trim() || 'contact';
          return new Response(out.vcard ?? '', { status: 200, headers: { ...BASE_HEADERS, 'content-type': 'text/vcard; charset=utf-8', 'content-disposition': `attachment; filename="${file}.vcf"` } });
        }
        return cardPage(out.shown, `https://${host}${CARD_PATH}${code}.vcf`);
      }

      const via = url.pathname.startsWith(SCAN_PATH) ? 'scan' : url.pathname.startsWith(CLICK_PATH) ? 'click' : null;
      if (via === null) return notFound();
      const [code = '', given = ''] = url.pathname.slice((via === 'scan' ? SCAN_PATH : CLICK_PATH).length).split('/');
      if (!CODE.test(code)) return notFound();
      const link = await linkAt(code, host);
      if (!link) return notFound();
      const contactId = via === 'click' && given !== '' && options.key !== null ? contactOfKey(options.key, link.id, given) : null;
      const result = await options.runtime().run(
        RECORD_TOOL,
        { linkId: link.id, via, scanner: opener.scanner, device: opener.device, country: from.country, region: from.region, city: from.city, contactId },
        asPlatform(link, from),
      );
      if (!result.ok) return notFound();
      const out = result.data as { target: string | null };
      return new Response(null, { status: 302, headers: { ...BASE_HEADERS, location: out.target ?? `https://${host}${GONE_PATH}${code}` } });
    },
  };
}
