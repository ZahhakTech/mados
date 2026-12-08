// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { addProviderConnection, type ConnectionGate } from '@mados/db';
import { moneyInput } from '@mados/shared/money-input';
import { ToolError, kept, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import { type AccountRow, type Deps, accountOf, canTakePayments, dbOf, invalid, logRow, notFound, num, one, payTool, providerOf, rows, snap } from '../common.ts';
import { providerUnknown } from '../ledger.ts';
import { ProviderRefusal, askProvider, opensIn, type PaymentProvider } from '../providers.ts';
import { CountryCode, EXAMPLE_ID, Id, Money, PaymentAccount, z } from '../schemas.ts';
import { accountOut } from '../store.ts';

const CONNECTIONS: ConnectionGate = { add: 'public.payments_connection_add', change: 'public.payments_connection_change' };

const SETTING = { kind: 'keys-permissions-payments' } as const;

const CLIENT_READ = 'clients.get';

async function placeCountry(context: ToolContext, options: { quiet?: boolean } = {}): Promise<string | null> {
  const id = context.tenant.subAccountId;
  if (id === null) return null;
  const read = await context.tools.call(CLIENT_READ, { id });
  if (!read.ok) {
    if (read.error.code === 'unknown_tool') return null;
    if (options.quiet === true && (read.error.code === 'forbidden' || read.error.code === 'not_found')) return null;
    throw new ToolError(read.error);
  }
  const country = (read.data as { country?: unknown }).country;
  return typeof country === 'string' ? country : null;
}

function countryName(code: string): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' }).of(code) ?? code;
  } catch {
    return code;
  }
}

const listed = (items: readonly string[]): string => (items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);

async function notOpenedIn(provider: PaymentProvider, country: string, others: readonly PaymentProvider[], atAccount: boolean): Promise<string> {
  const name = countryName(country);
  const candidates = others.filter((p) => p.id !== provider.id);
  const opens = await Promise.all(candidates.map((p) => opensIn(p, country)));
  const serving = candidates.filter((_, i) => opens[i] === true).map((p) => p.title);
  const instead = serving.length > 0 ? `Connect ${listed(serving)} instead, which does. ` : '';
  const elsewhere = 'If the business is registered in another country, name that country. ';
  const byHand = atAccount ? '' : 'Meanwhile invoices can still be sent and paid by bank transfer or cash: switch those on with payments.manual-methods.update, then record each payment as it arrives.';
  return `${provider.title} does not open accounts for businesses in ${name} (${country}). ${instead}${elsewhere}${byHand}`.trim();
}

export function accountTools(deps: Deps): AnyTool[] {
  const connect = payTool({
    name: 'payments.accounts.connect',
    title: 'Connect a Payment account',
    description:
      "Connects a payment provider's account through the provider's own onboarding: for the Sub-account the call runs in, or at Account scope for the Account. The account starts in onboarding and takes payments once the provider says it is ready. The provider opens it in the business's country: the one given, else the Sub-account's; at Account scope only the one given (Stripe refuses without one). A provider that opens no accounts for businesses in that country, as the provider itself lists them (Stripe in Georgia, say; payments.providers.list's servesCountry), is refused before any onboarding opens, saying what the business can do instead; any other refusal is the provider's own, in its words. payments.accounts.onboarding gives a fresh link while it is onboarding.",
    input: z.object({ provider: z.string().min(1), label: z.string().trim().min(1).optional(), country: CountryCode.optional() }),
    output: z.object({ account: PaymentAccount, onboardingUrl: z.url() }),
    scope: 'either',
    tables: ['payments.accounts'],
    actionClass: 'reversible',
    action: 'manage-settings',
    sensitive: SETTING,
    includes: [CLIENT_READ],
    examples: [{ provider: 'fake' }],
    async handler(input, context) {
      const provider = deps.providers.get(input.provider);
      if (!provider || provider.offered?.() === false) {
        throw invalid('provider', `There is no payment provider "${input.provider}" to connect now. The providers on offer are ${[...deps.providers.values()].filter((p) => p.offered?.() !== false).map((p) => p.id).join(', ')}.`);
      }
      const db = dbOf(context);
      const tenant = context.tenant;
      const place = { subAccountId: tenant.subAccountId, accountId: tenant.accountId };
      const country = input.country ?? (await placeCountry(context));
      const offered = [...deps.providers.values()].filter((p) => p.offered?.() !== false);
      const countryPath = input.country === undefined ? 'provider' : 'country';
      if (country !== null && (await opensIn(provider, country)) === false) {
        throw invalid(countryPath, await notOpenedIn(provider, country, offered, tenant.subAccountId === null));
      }
      const started = await provider.connect({ accountId: tenant.accountId, subAccountId: tenant.subAccountId, label: input.label ?? null, country }).catch((error: unknown) => {
        if (error instanceof ProviderRefusal) throw invalid(error.code === 'country_required' ? 'country' : 'provider', error.message);
        throw error;
      });
      const others = await one<{ n: string }>(
        db,
        `SELECT count(*) AS n FROM payments.accounts WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2::uuid AND status <> 'disconnected' AND deleted_at IS NULL`,
        [tenant.accountId, tenant.subAccountId],
      );
      const id = uuidv7();
      await db.query(
        `INSERT INTO payments.accounts (account_id, id, sub_account_id, provider, provider_account_id, label, is_default, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp())`,
        [tenant.accountId, id, tenant.subAccountId, provider.id, started.providerAccountId, input.label ?? null, num(others?.n) === 0],
      );
      await addProviderConnection(db, { provider: provider.id, ref: id, secrets: [provider.signingSecret(started.providerAccountId)] }, CONNECTIONS);
      await logRow(context, 'payment-account', place, id, null);
      const row = await accountOf(db, tenant, id);
      if (!row) throw new Error('the Payment account vanished');
      return { account: accountOut(row), onboardingUrl: started.onboardingUrl };
    },
  });

  const onboarding = payTool({
    name: 'payments.accounts.onboarding',
    title: "Continue a Payment account's onboarding",
    description:
      "A fresh link into the provider's own onboarding for a Payment account still in onboarding, for the Sub-account the call runs in or at Account scope the Account's own: the way back when the first link was closed or expired. It changes nothing.",
    input: z.object({ id: Id }),
    output: z.object({ onboardingUrl: z.url() }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    action: 'manage-settings',
    sensitive: SETTING,
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const row = await accountOf(dbOf(context), context.tenant, input.id);
      if (!row) throw notFound();
      if (row.status !== 'onboarding') {
        throw invalid(
          'id',
          row.status === 'ready'
            ? "This Payment account has finished the provider's onboarding already and takes payments."
            : 'This Payment account is disconnected, so its onboarding cannot go on. Connect the provider again instead.',
        );
      }
      const provider = deps.providers.get(row.provider);
      if (!provider?.onboardingLink) {
        throw invalid('id', `${provider?.title ?? row.provider} cannot open this account's onboarding again here. Disconnect it and connect the provider again.`);
      }
      const link = await provider.onboardingLink({ providerAccountId: row.provider_account_id }).catch((error: unknown) => {
        if (error instanceof ProviderRefusal) throw invalid('id', error.message);
        throw error;
      });
      return { onboardingUrl: link.onboardingUrl };
    },
  });

  const list = payTool({
    name: 'payments.accounts.list',
    title: 'List Payment accounts',
    description:
      "The Payment accounts of the Sub-account the call runs in, or at Account scope the Account's own, oldest first, each with the currencies its provider takes payments in, whether its provider runs subscriptions itself (runsSubscriptions: a Client plan's or resold product's page needs it), and the business name and country (ISO 3166-1 alpha-2) the provider holds for it, each null while the provider holds none (an onboarding not finished).",
    input: z.object({}),
    output: z.object({ accounts: z.array(PaymentAccount.extend({ currencies: z.array(z.string()), runsSubscriptions: z.boolean(), name: z.string().nullable(), country: z.string().nullable() })) }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{}],
    async handler(_input, context) {
      const found = await rows<AccountRow>(
        dbOf(context),
        `SELECT * FROM payments.accounts WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2::uuid AND deleted_at IS NULL ORDER BY created_at, id`,
        [context.tenant.accountId, context.tenant.subAccountId],
      );
      const currencies = async (row: AccountRow) => [...((await deps.providers.get(row.provider)?.currencies(row.provider_account_id)) ?? [])];
      const profile = async (row: AccountRow) => (await deps.providers.get(row.provider)?.profile?.(row.provider_account_id).catch(() => null)) ?? { name: null, country: null };
      return {
        accounts: await Promise.all(
          found.map(async (row) => {
            const [taken, held] = await Promise.all([currencies(row), profile(row)]);
            return { ...accountOut(row), currencies: taken, runsSubscriptions: deps.providers.get(row.provider)?.subscriptions !== undefined, name: held.name, country: held.country };
          }),
        ),
      };
    },
  });

  const providers = payTool({
    name: 'payments.providers.list',
    title: 'List payment providers',
    description:
      "The payment providers a Payment account can be connected through (payments.accounts.connect takes the id), each with the payment methods its accounts take, whether it takes in-person tap to pay, whether it needs the business's country to connect (needsCountry: at Account scope nothing fills it), the countries whose businesses it opens accounts for, as the provider lists them (countries; null for any, or while its list cannot be read), and whether it opens one in the Sub-account's country (servesCountry; null at Account scope, while the Sub-account names no country, or while the provider's list cannot be read). country is the Sub-account's country, null when it has none.",
    input: z.object({}),
    output: z.object({
      country: CountryCode.nullable(),
      providers: z.array(
        z.object({ id: z.string(), title: z.string(), methods: z.array(z.string()), tapToPay: z.boolean(), needsCountry: z.boolean(), countries: z.array(z.string()).nullable(), servesCountry: z.boolean().nullable() }),
      ),
    }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    action: 'view',
    includes: [CLIENT_READ],
    examples: [{}],
    async handler(_input, context) {
      const country = await placeCountry(context, { quiet: true });
      const offered = [...deps.providers.values()].filter((p) => p.offered?.() !== false);
      return {
        country,
        providers: await Promise.all(
          offered.map(async (p) => {
            const countries = p.countries ? await p.countries().catch(() => null) : null;
            const serves = !p.countries ? true : countries === null ? null : country !== null && countries.includes(country);
            return {
              id: p.id,
              title: p.title,
              methods: [...p.methods],
              tapToPay: p.tapToPay,
              needsCountry: p.needsCountry === true,
              countries: countries === null ? null : [...countries],
              servesCountry: country === null ? null : serves,
            };
          }),
        ),
      };
    },
  });

  const setDefault = payTool({
    name: 'payments.accounts.set-default',
    title: 'Make a Payment account the default',
    description: 'New sales of the place use this Payment account. Payments, refunds and subscriptions already taken stay on the account that took them.',
    input: z.object({ id: Id }),
    output: PaymentAccount,
    scope: 'either',
    tables: ['payments.accounts'],
    actionClass: 'reversible',
    action: 'manage-settings',
    sensitive: SETTING,
    examples: [{ id: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }],
    async handler(input, context) {
      const db = dbOf(context);
      const tenant = context.tenant;
      const place = { subAccountId: tenant.subAccountId, accountId: tenant.accountId };
      const target = await accountOf(db, tenant, input.id, { lock: true });
      if (!target) throw notFound();
      if (!canTakePayments(target)) {
        throw invalid('id', 'This Payment account cannot take payments yet, so it cannot be the default for new sales. Finish the provider\'s onboarding first.');
      }
      if (target.is_default) return kept(context, accountOut(target));
      const current = await rows<{ id: string }>(
        db,
        `SELECT id FROM payments.accounts WHERE account_id = $1 AND sub_account_id IS NOT DISTINCT FROM $2::uuid AND is_default AND deleted_at IS NULL ORDER BY id FOR UPDATE`,
        [tenant.accountId, tenant.subAccountId],
      );
      for (const old of current) {
        const before = await snap(db, 'payment-account', place, old.id);
        await db.query('UPDATE payments.accounts SET is_default = false, version = version + 1 WHERE account_id = $1 AND id = $2', [tenant.accountId, old.id]);
        await logRow(context, 'payment-account', place, old.id, before);
      }
      const before = await snap(db, 'payment-account', place, target.id);
      await db.query('UPDATE payments.accounts SET is_default = true, version = version + 1 WHERE account_id = $1 AND id = $2', [tenant.accountId, target.id]);
      await logRow(context, 'payment-account', place, target.id, before);
      const row = await accountOf(db, tenant, target.id);
      if (!row) throw notFound();
      return accountOut(row);
    },
  });

  const disconnect = payTool({
    name: 'payments.accounts.disconnect',
    title: 'Disconnect a Payment account',
    description: 'Stops a Payment account taking new payments. An account that running subscriptions use cannot be disconnected until they are moved or ended. Undo cannot reconnect it: its readiness is the provider\'s word, so connect it again instead.',
    input: z.object({ id: Id }),
    output: PaymentAccount,
    scope: 'either',
    tables: ['payments.accounts'],
    actionClass: 'compensatable',
    undo: { none: "A disconnected Payment account is connected again with payments.accounts.connect, not undone: whether it may take payments is the provider's word." },
    action: 'manage-settings',
    sensitive: SETTING,
    examples: [{ id: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b' }],
    async handler(input, context) {
      const db = dbOf(context);
      const tenant = context.tenant;
      const place = { subAccountId: tenant.subAccountId, accountId: tenant.accountId };
      const target = await accountOf(db, tenant, input.id, { lock: true });
      if (!target) throw notFound();
      if (target.status === 'disconnected') return kept(context, accountOut(target));
      const running = await one<{ n: string }>(
        db,
        `SELECT count(*) AS n FROM payments.subscriptions WHERE account_id = $1 AND payment_account_id = $2 AND status <> 'cancelled' AND deleted_at IS NULL`,
        [tenant.accountId, target.id],
      );
      const n = num(running?.n);
      if (n > 0) {
        throw invalid('id', `${n} running subscription${n === 1 ? '' : 's'} use${n === 1 ? 's' : ''} this Payment account. Move or end ${n === 1 ? 'it' : 'them'} first, then disconnect it.`);
      }
      const before = await snap(db, 'payment-account', place, target.id);
      await db.query('SELECT payments.account_disconnect($1)', [target.id]);
      await logRow(context, 'payment-account', place, target.id, before);
      const row = await accountOf(db, tenant, target.id);
      if (!row) throw new ToolError({ code: 'not_found', message: 'Not found.' });
      return accountOut(row);
    },
  });

  const cardFields = payTool({
    name: 'payments.card-fields.get',
    title: 'Open the card fields of a Payment account',
    description:
      "Use this to open a payment provider's own card fields, in a frame, for the Payment account a card is for. With sellerAccountId, the Account that sells to this one, asked only inside snapshots.shared.get for a priced share link (the token goes to snapshots.purchase as its card); with subAccountId, the Payment account that Sub-account's Brand sells through (the token goes to wallet.billing-card.set). The page asks the frame for a token with the CARD_FIELDS_* messages of @mados/shared; the card number never reaches us. url is null when there is no working Payment account there.",
    input: z.object({ sellerAccountId: Id.optional(), subAccountId: Id.optional() }),
    output: z.object({ url: z.string().nullable() }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{ subAccountId: EXAMPLE_ID }],
    async handler(input, context) {
      const db = dbOf(context);
      const { accountId, subAccountId: here } = context.tenant;
      if ((input.sellerAccountId === undefined) === (input.subAccountId === undefined)) throw invalid('sellerAccountId', 'Name either sellerAccountId (the Account selling) or subAccountId (whose billing card it is).');
      let found: { provider: string; providerAccountId: string } | null = null;
      if (input.sellerAccountId !== undefined) {
        if (!(context.via ?? []).includes('snapshots.shared.get')) throw new ToolError({ code: 'forbidden', message: "Another Account's card fields open only for a priced share link: ask snapshots.shared.get with the link's token." });
        if (here !== null) throw invalid('sellerAccountId', "Another Account's sale is paid at Account scope, not from inside a Sub-account.");
        if (input.sellerAccountId === accountId) throw invalid('sellerAccountId', 'An Account does not buy from itself.');
        const target = (await one<{ t: { paymentAccountId: string; provider: string } | null }>(db, 'SELECT payments.account_sale_target($1) AS t', [input.sellerAccountId]))?.t ?? null;
        const providerAccountId = target ? await deps.providerAccountOf(target.paymentAccountId) : null;
        found = target && providerAccountId !== null ? { provider: target.provider, providerAccountId } : null;
      } else if (input.subAccountId !== undefined) {
        const sub = input.subAccountId;
        const reached = here !== null ? sub === here : (await one<{ ok: boolean }>(db, 'SELECT $1::uuid = ANY ((SELECT tenancy.sub_account_ids())::uuid[]) AS ok', [sub]))?.ok === true;
        if (!reached) throw notFound();
        const live = (await one<{ live: boolean }>(db, 'SELECT tenancy.sub_account_live($1, $2) AS live', [accountId, sub]))?.live === true;
        if (!live) throw notFound();
        const selling = await deps.sellingAccount(accountId, sub);
        found = selling === null ? null : await deps.accountPaymentAccount(accountId, selling);
      }
      const provider = found ? deps.providers.get(found.provider) : undefined;
      if (!found || !provider) return { url: null };
      return { url: provider.cardFields({ providerAccountId: found.providerAccountId, setupId: '' }).url };
    },
  });

  const MOST = 1_000_000_000_000;

  const accountSale = payTool({
    name: 'payments.account-sales.charge',
    title: "Pay another Account's sale",
    description:
      "Pays another Account for what it sells this Account, through the seller Account's own Payment account, from inside the purchase that sells it (snapshots.purchase, at the listing's price): it is never called on its own. A declined card charges nothing and answers why. The same reference answers the first payment again and charges nothing.",
    input: z.object({
      sellerAccountId: Id,
      amount: moneyInput({ currency: Money.shape.currency, min: 0, max: MOST }),
      card: z.string().min(1),
      description: z.string().min(1),
      reference: z.string().min(1),
    }),
    output: z.object({ status: z.enum(['paid', 'pending']), providerPaymentId: z.string(), check: z.object({ url: z.string() }).optional() }),
    scope: 'account',
    tables: ['payments.account_sales'],
    actionClass: 'compensatable',
    action: 'create',
    sensitive: { kind: 'money-above-cap' },
    nestedIn: ['snapshots.purchase'],
    examples: [{ sellerAccountId: EXAMPLE_ID, amount: { amountMicros: 49_000_000, currency: 'USD' }, card: 'tok_fake_visa', description: 'Dental starter', reference: 'example-purchase' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const accountId = context.tenant.accountId;
      if (input.sellerAccountId === accountId) throw invalid('sellerAccountId', 'An Account does not buy from itself.');
      const found = (await one<{ t: { paymentAccountId: string; provider: string } | null }>(db, 'SELECT payments.account_sale_target($1) AS t', [input.sellerAccountId]))?.t ?? null;
      const providerAccountId = found ? await deps.providerAccountOf(found.paymentAccountId) : null;
      if (!found || providerAccountId === null) throw invalid('sellerAccountId', 'The seller has no working Payment account to take this payment.');
      const target = { ...found, providerAccountId };
      const paid = await one<{ status: 'paid' | 'pending'; provider_payment_id: string }>(
        db,
        "SELECT status, provider_payment_id FROM payments.account_sales WHERE account_id = $1 AND counterparty_account_id = $2 AND direction = 'bought' AND reference = $3",
        [accountId, input.sellerAccountId, input.reference],
      );
      const provider = providerOf(deps, target.provider);
      if (paid) {
        const found = paid.status === 'pending' ? await provider.findCharge?.({ providerAccountId: target.providerAccountId, idempotencyKey: `account-sale:${accountId}:${input.reference}` }).catch(() => null) : null;
        return kept(context, { status: paid.status, providerPaymentId: paid.provider_payment_id, ...(found?.status === 'action_required' ? { check: { url: found.check.url } } : {}) });
      }
      const request = {
        providerAccountId: target.providerAccountId,
        amountMicros: input.amount.amountMicros,
        currency: input.amount.currency,
        method: 'card' as const,
        card: input.card,
        customer: accountId,
        description: input.description,
        subAccountId: null,
        idempotencyKey: `account-sale:${accountId}:${input.reference}`,
      };
      await context.costs({ amountMicros: input.amount.amountMicros, currency: input.amount.currency, description: input.description });
      const answer = await askProvider(() => provider.charge(request));
      if (answer.outcome === 'declined') throw invalid('card', `The payment was refused: ${answer.refusal.message}`);
      if (answer.outcome === 'unknown') throw providerUnknown(answer.error);
      const charged = answer.value;
      await deps.recordSaleCharge({
        sellerAccountId: input.sellerAccountId,
        paymentAccountId: target.paymentAccountId,
        providerPaymentId: charged.id,
        buyerAccountId: accountId,
        reference: input.reference,
        amountMicros: input.amount.amountMicros,
        currency: input.amount.currency,
      });
      const status = charged.status === 'succeeded' ? ('paid' as const) : ('pending' as const);
      const id = uuidv7();
      await db.query(
        `INSERT INTO payments.account_sales (account_id, id, counterparty_account_id, direction, amount, currency, description, reference, payment_account_id, provider_payment_id, status)
         VALUES ($1, $2, $3, 'bought', $4, $5, $6, $7, $8, $9, $10)`,
        [accountId, id, input.sellerAccountId, String(input.amount.amountMicros), input.amount.currency, input.description, input.reference, target.paymentAccountId, charged.id, status],
      );
      await db.query('SELECT payments.account_sale_sold($1, $2, $3, $4, $5, $6, $7, $8, $9)', [
        input.sellerAccountId,
        uuidv7(),
        String(input.amount.amountMicros),
        input.amount.currency,
        input.description,
        input.reference,
        target.paymentAccountId,
        charged.id,
        'pending',
      ]);
      await logRow(context, 'account-sale', { subAccountId: null, accountId }, id, null);
      return { status, providerPaymentId: charged.id, ...(charged.status === 'action_required' ? { check: { url: charged.check.url } } : {}) };
    },
  });

  return [connect, onboarding, list, providers, setDefault, disconnect, cardFields, accountSale];
}
