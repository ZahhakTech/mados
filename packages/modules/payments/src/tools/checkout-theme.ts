// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { kept, sameValue, uuidv7, type AnyTool } from '@mados/tools';
import { ButtonText, CheckoutTheme, LogoUrl, ThemeColour, checkoutTheme, themeIn, themeStored, unreadableAccent } from '../checkout-theme.ts';
import { CATALOGUE, dbOf, invalid, logRow, payTool, placeOf, settingsOf, snap } from '../common.ts';
import { z } from '../schemas.ts';

const PARTS = ['accent', 'background', 'logoUrl', 'buttonText'] as const;

export function checkoutThemeTools(): AnyTool[] {
  const get = payTool({
    name: 'payments.checkout-theme.get',
    title: 'Read the checkout theme',
    description:
      "How this Sub-account's hosted pages look beside its Brand's own look: a checkout's or payment link's pay page, an invoice's, an estimate's, a card link's and a document to sign. Each part is null where the Brand's stands: the accent colour (the Brand's primary colour), the page background (the Brand's background), the logo (the Brand's logo) and the pay button's words (\"Pay {amount}\").",
    input: z.object({}),
    output: CheckoutTheme,
    tables: [],
    actionClass: 'read',
    action: 'view',
    copy: CATALOGUE,
    examples: [{}],
    async handler(_input, context) {
      return checkoutTheme(dbOf(context), placeOf(context));
    },
  });

  const update = payTool({
    name: 'payments.checkout-theme.update',
    title: 'Change the checkout theme',
    description:
      "Sets how this Sub-account's hosted pages (pay pages for checkouts, payment links and invoices; estimates, card links and documents to sign) look beside its Brand's look: an accent colour and a page background (six-digit hex), a logo (an https address of a picture, such as one from the media library) and the pay button's words ({amount} stands for what it pays, at most 40 characters). A part left out stays as it is; null gives it back to the Brand. No CSS is taken. The words on the accent are light or dark, whichever reads; an accent neither reads on (or too pale to show on the page's card) is refused, naming the contrast it fails. Saving what is already set changes nothing.",
    input: z.object({
      accent: ThemeColour.nullable().optional(),
      background: ThemeColour.nullable().optional(),
      logoUrl: LogoUrl.nullable().optional(),
      buttonText: ButtonText.nullable().optional(),
    }),
    output: CheckoutTheme,
    tables: ['payments.settings'],
    actionClass: 'reversible',
    action: 'manage-settings',
    copy: CATALOGUE,
    examples: [{ accent: '#0b6e4f', background: '#f4f1ea', buttonText: 'Complete my order, {amount}' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      if (PARTS.every((part) => input[part] === undefined)) throw invalid('accent', 'Name a part to change: accent, background, logoUrl or buttonText.');
      const unreadable = input.accent ? unreadableAccent(input.accent) : null;
      if (unreadable !== null) throw invalid('accent', unreadable);
      const settings = await settingsOf(db, place, { lock: true });
      const current = themeIn(settings.checkout_theme);
      const next: CheckoutTheme = { ...current };
      for (const part of PARTS) {
        const given = input[part];
        if (given !== undefined) next[part] = given;
      }
      if (sameValue(next, current)) return kept(context, current);
      let id = settings.id;
      if (id === null) {
        id = uuidv7();
        await db.query('INSERT INTO payments.settings (sub_account_id, account_id, id) VALUES ($1, $2, $3)', [place.subAccountId, place.accountId, id]);
      }
      const before = await snap(db, 'payment-settings', place, id);
      await db.query('UPDATE payments.settings SET checkout_theme = $3, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2', [place.subAccountId, place.accountId, JSON.stringify(themeStored(next))]);
      await logRow(context, 'payment-settings', place, id, before);
      return next;
    },
  });

  return [get, update];
}
