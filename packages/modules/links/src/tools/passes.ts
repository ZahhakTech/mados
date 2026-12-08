// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, dbOf, kept, notFound, one, placeOf, recordTool, rows } from '@mados/record-core';
import { EventJobInput, ToolError, uuidv7, type AnyTool } from '@mados/tools';
import sharp from 'sharp';
import * as z from 'zod';
import { MODULE, addressesOf, loadLink, LINK_KIND } from '../store.ts';
import { WALLET_PLATFORMS, type WalletIssuer, type WalletPassContent, type WalletPlatform } from '../wallets.ts';

export const LINK_CHANGED = 'links.link.changed';
const PASS_ISSUED = 'links.wallet-pass.issued';
const PASSES_PUSHED = 'links.wallet-passes.pushed';

const WalletPass = z.object({
  id: Id,
  linkId: Id,
  platform: z.enum(WALLET_PLATFORMS),
  url: z.string(),
  organization: z.string(),
  logoUrl: z.string().nullable(),
  barcode: z.string(),
  voided: z.boolean(),
});

interface PassRow {
  id: string;
  link_id: string;
  platform: WalletPlatform;
  url: string;
  organization: string;
  logo_url: string | null;
  voided: boolean;
}

const SELECT = 'SELECT id, link_id, platform, url, organization, logo_url, voided FROM link_wallet_passes';

async function initialLogo(name: string): Promise<Buffer> {
  const letter = (name.trim()[0] ?? '?').toUpperCase().replace(/[&<>"']/g, '');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160"><rect width="160" height="160" rx="32" fill="#1f2937"/><text x="80" y="108" font-size="88" font-family="Helvetica, Arial, sans-serif" text-anchor="middle" fill="#ffffff">${letter}</text></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

export function passTools(issuer: WalletIssuer | null): AnyTool[] {
  const out = (row: PassRow, barcode: string): z.input<typeof WalletPass> => ({ id: row.id, linkId: row.link_id, platform: row.platform, url: row.url, organization: row.organization, logoUrl: row.logo_url, barcode, voided: row.voided });

  async function contentOf(serial: string, platform: WalletPlatform, link: { name: string; host: string; code: string; deleted_at: Date | null }, organization: string, logoUrl: string | null): Promise<WalletPassContent> {
    return { serial, platform, organization, description: link.name, logoPng: logoUrl === null ? await initialLogo(organization) : null, logoUrl, barcode: addressesOf(link).qrUrl, voided: link.deleted_at !== null };
  }

  const create = recordTool({
    name: 'links.wallet-pass.create',
    title: 'Offer a code or card as a wallet pass',
    description:
      "Offers a link (a QR code, business card or ticket) as a pass for Apple Wallet (ios) or Google Wallet (android): it shows the business's name, logo and code, and its code holds the link's own address, so it keeps working when the destination changes. Deleting the link voids the pass. Answers the address a phone adds the pass from.",
    input: z.object({ linkId: Id, platform: z.enum(WALLET_PLATFORMS) }),
    output: WalletPass,
    tables: ['link_wallet_passes'],
    actionClass: 'irreversible',
    undo: { none: 'A pass on a phone cannot be taken back; deleting the link voids it.' },
    permission: { module: MODULE, action: 'create' },
    includes: ['clients.get', 'brands.theme.get'],
    examples: [{ linkId: EXAMPLE_ID, platform: 'ios' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const link = await loadLink(db, place, input.linkId);
      if (!link || link.deleted_at !== null) throw notFound();
      const barcode = addressesOf(link).qrUrl;
      const existing = await one<PassRow>(db, `${SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND link_id = $3 AND platform = $4`, [place.subAccountId, place.accountId, link.id, input.platform]);
      if (existing && !existing.voided) return kept(context, out(existing, barcode));
      if (!issuer) throw new ToolError({ code: 'internal', message: 'Phone wallets are not connected on this server, so passes cannot be offered yet.' });
      const client = await context.tools.call('clients.get', { id: place.subAccountId });
      if (!client.ok) throw new ToolError(client.error);
      const theme = await context.tools.call('brands.theme.get', {});
      const named = (client.data as { name?: unknown }).name;
      const organization = typeof named === 'string' && named !== '' ? named.slice(0, 200) : 'Our business';
      const logo = theme.ok ? (theme.data as { logoUrl?: unknown }).logoUrl : null;
      const logoUrl = typeof logo === 'string' && logo !== '' ? logo : null;
      const id = existing?.id ?? uuidv7();
      const content = await contentOf(id, input.platform, link, organization, logoUrl);
      const issued = await context.outside(() => (existing ? issuer.update(existing.url, content).then(() => ({ url: existing.url })) : issuer.issue(content)), existing ? { again: 'checks-first' } : { again: { never: 'the wallet makes a new pass each time it is asked, so the one made before would be left behind unrecorded' } });
      const now = new Date(context.now()).toISOString();
      const fresh = dbOf(context);
      if (existing) {
        await fresh.query('UPDATE link_wallet_passes SET voided = false, organization = $4, logo_url = $5, updated_at = $6 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id, organization, logoUrl, now]);
      } else {
        await fresh.query(
          'INSERT INTO link_wallet_passes (sub_account_id, account_id, id, link_id, platform, url, organization, logo_url, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)',
          [place.subAccountId, place.accountId, id, link.id, input.platform, issued.url, organization, logoUrl, now],
        );
      }
      const row: PassRow = { id, link_id: link.id, platform: input.platform, url: issued.url, organization, logo_url: logoUrl, voided: false };
      context.activity.event({ type: PASS_ISSUED, schemaVersion: 1, recordKind: LINK_KIND, recordId: link.id, data: { passId: id, linkId: link.id, platform: input.platform } });
      return out(row, barcode);
    },
  });

  const get = recordTool({
    name: 'links.wallet-passes.get',
    title: 'Read a wallet pass',
    description: 'A wallet pass: its link, phone platform, the address a phone adds it from, what it shows and whether it is void.',
    input: z.object({ id: Id }),
    output: WalletPass,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await one<PassRow>(db, `${SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, input.id]);
      if (!row) throw notFound();
      const link = await loadLink(db, place, row.link_id);
      if (!link) throw notFound();
      return out(row, addressesOf(link).qrUrl);
    },
  });

  const sync = recordTool({
    name: 'links.wallet-passes.sync',
    title: "Bring a link's wallet passes up to date",
    description: "The platform's own job: once a link is deleted or brought back, pushes the change to every wallet pass of it, so a deleted link's pass shows as void.",
    input: EventJobInput,
    output: z.object({ updated: z.number().int() }),
    tables: ['link_wallet_passes'],
    actionClass: 'irreversible',
    undo: { none: 'A pass pushed to phones cannot be taken back; a later change pushes again.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'view' },
    onEvents: [LINK_CHANGED],
    examples: [{ eventId: EXAMPLE_ID, type: LINK_CHANGED, recordKind: LINK_KIND, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.recordKind !== LINK_KIND || input.recordId === null) return kept(context, { updated: 0 });
      const link = await loadLink(db, place, input.recordId);
      if (!link) return kept(context, { updated: 0 });
      const voided = link.deleted_at !== null;
      const stale = await rows<PassRow>(db, `${SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND link_id = $3 AND voided <> $4`, [place.subAccountId, place.accountId, link.id, voided]);
      if (stale.length === 0 || !issuer) return kept(context, { updated: 0 });
      const contents = await Promise.all(stale.map((p) => contentOf(p.id, p.platform, link, p.organization, p.logo_url)));
      await context.outside(async () => {
        for (const [n, pass] of stale.entries()) {
          const content = contents[n];
          if (content) await issuer.update(pass.url, content);
        }
      }, { again: 'checks-first' });
      const fresh = dbOf(context);
      await fresh.query('UPDATE link_wallet_passes SET voided = $4, updated_at = $5 WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [place.subAccountId, place.accountId, stale.map((p) => p.id), voided, new Date(context.now())]);
      context.activity.event({ type: PASSES_PUSHED, schemaVersion: 1, recordKind: LINK_KIND, recordId: link.id, data: { linkId: link.id, voided, passIds: stale.map((p) => p.id) } });
      return { updated: stale.length };
    },
  });

  return [create, get, sync];
}
