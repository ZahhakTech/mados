// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { kept, sameValue, type AnyTool } from '@mados/tools';
import { type AccountRow, type Deps, accountOf, dbOf, invalid, logRow, notFound, payTool, placeOf, providerOf, rows, snap } from '../common.ts';
import { isWholeMinor } from '../money.ts';
import { FEE_BPS_MAX, FEE_METHODS, type ProcessingFee, SURCHARGE_NOTICE, processingFeeOf, surchargeCheck } from '../processing-fees.ts';
import { EXAMPLE_ID, Id, Money, MoneyInput, PaymentMethodKind, z } from '../schemas.ts';

const SETTING = { kind: 'keys-permissions-payments' } as const;

const FeeMethod = z.enum(FEE_METHODS);

const FeeOut = z.object({
  paymentAccountId: Id,
  label: z.string().nullable(),
  provider: z.string(),
  offers: z.array(PaymentMethodKind),
  on: z.boolean(),
  basisPoints: z.number().int(),
  flat: Money.nullable(),
  methods: z.array(FeeMethod),
});

function feeOut(deps: Deps, account: AccountRow, fee: ProcessingFee): z.output<typeof FeeOut> {
  const offers = [...(deps.providers.get(account.provider)?.methods ?? [])];
  return {
    paymentAccountId: account.id,
    label: account.label,
    provider: account.provider,
    offers,
    on: fee.on,
    basisPoints: fee.basisPoints,
    flat: fee.flat === null ? null : { amountMicros: fee.flat.amountMicros, currency: fee.flat.currency },
    methods: [...fee.methods],
  };
}

export function processingFeeTools(deps: Deps): AnyTool[] {
  const get = payTool({
    name: 'payments.processing-fees.get',
    title: 'Read the processing fees',
    description:
      "The processing fee each of this Sub-account's Payment accounts passes on to payers, off unless switched on: a share of the amount in basis points (250 is 2.5%) and/or a flat amount, on the methods it names (cards by default); the whole fee is never more than 10% of the amount paid, so the lesser is charged. A payer bears it only on a hosted page (an invoice's pay page, a checkout's, a payment link's or a cart's), shown before paying and on the receipt as its own line; never on a renewal, staff's charge of a saved card, tap to pay, a document paid as it is signed, an upsell, a manual method or a gift card's part. The notice says where passing fees on is restricted.",
    input: z.object({}),
    output: z.object({ fees: z.array(FeeOut), notice: z.string() }),
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{}],
    async handler(_input, context) {
      const place = placeOf(context);
      const accounts = await rows<AccountRow>(
        dbOf(context),
        "SELECT * FROM payments.accounts WHERE account_id = $1 AND sub_account_id = $2 AND deleted_at IS NULL AND status <> 'disconnected' ORDER BY created_at, id",
        [place.accountId, place.subAccountId],
      );
      return { fees: accounts.map((a) => feeOut(deps, a, processingFeeOf(a))), notice: SURCHARGE_NOTICE };
    },
  });

  const update = payTool({
    name: 'payments.processing-fees.update',
    title: 'Change a processing fee',
    description:
      "Sets the processing fee a Payment account passes on to payers on its hosted pages (an invoice's pay page, a checkout's, a payment link's, a cart's): on or off, a share of the amount paid now in basis points (0 to 1000, so at most 10%; 250 is 2.5%) worked out after a discount, with tax and before a tip, rounded half up to the minor unit, and/or a flat amount (whole minor units, 0 or more, added only to payments in its currency; 0 or null takes it off), on the methods named (from the ones its provider takes; cards by default). The whole fee, share and flat amount together, is never more than 10% of the amount paid (rounded half up to the minor unit): a payer is charged the lesser, and their page and receipt show that figure. Payers see it before paying and confirm it. A part left out stays as it is. Passing fees on is restricted in some places: switching one on answers that warning (warnings). Saving what is already set changes nothing.",
    input: z.object({
      paymentAccountId: Id,
      on: z.boolean().optional(),
      basisPoints: z.number().int().min(0).max(FEE_BPS_MAX).optional(),
      flat: MoneyInput.nullable().optional(),
      methods: z.array(FeeMethod).min(1).optional(),
    }),
    output: z.object({ fee: FeeOut, warnings: z.array(z.string()) }),
    tables: ['payments.accounts'],
    actionClass: 'reversible',
    action: 'manage-settings',
    sensitive: SETTING,
    examples: [{ paymentAccountId: EXAMPLE_ID, on: true, basisPoints: 300 }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      if (input.on === undefined && input.basisPoints === undefined && input.flat === undefined && input.methods === undefined) {
        throw invalid('on', 'Name something to change: on, basisPoints, flat or methods.');
      }
      if (input.flat && (input.flat.amountMicros < 0 || !isWholeMinor(input.flat.amountMicros, input.flat.currency))) {
        throw invalid('flat', 'A flat fee is an amount of 0 or more in whole minor units, such as cents; 0 or null takes it off.');
      }
      const account = await accountOf(db, context.tenant, input.paymentAccountId, { lock: true });
      if (!account || account.sub_account_id === null || account.status === 'disconnected') throw notFound();
      const current = processingFeeOf(account);
      const next: ProcessingFee = {
        on: input.on ?? current.on,
        basisPoints: input.basisPoints ?? current.basisPoints,
        flat: input.flat === undefined ? current.flat : input.flat === null || input.flat.amountMicros === 0 ? null : { amountMicros: input.flat.amountMicros, currency: input.flat.currency },
        methods: input.methods === undefined ? current.methods : [...new Set(input.methods)],
      };
      const offers: readonly string[] = providerOf(deps, account.provider).methods;
      const missing = next.methods.filter((m) => !offers.includes(m));
      if (missing.length > 0) throw invalid('methods', `This Payment account's provider does not take ${missing.join(', ')}; it takes ${offers.join(', ')}.`);
      if (next.on && next.basisPoints === 0 && next.flat === null) throw invalid('basisPoints', 'A fee switched on needs a share (basisPoints) or a flat amount.');
      const warnings = surchargeCheck(next, account);
      if (sameValue(next, current)) return kept(context, { fee: feeOut(deps, account, current), warnings });
      const before = await snap(db, 'payment-account', place, account.id);
      await db.query('UPDATE payments.accounts SET processing_fee = $3, version = version + 1 WHERE account_id = $1 AND id = $2', [place.accountId, account.id, JSON.stringify(next)]);
      await logRow(context, 'payment-account', place, account.id, before);
      const after = await accountOf(db, context.tenant, account.id);
      if (!after) throw notFound();
      return { fee: feeOut(deps, after, processingFeeOf(after)), warnings };
    },
  });

  return [get, update];
}
