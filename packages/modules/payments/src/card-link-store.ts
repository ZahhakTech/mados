// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { addPublicToken } from '@mados/db';
import type { Place } from '@mados/record-core';
import { uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { type AccountRow, type Deps, dbOf, invalid, logRow, one, pageExpiry, pageLinks, providerOf } from './common.ts';
import { type PayerCheck, ProviderRefusal } from './providers.ts';

export const CARD_LINK_KIND = 'payments.card-link';

export type SubscriptionChange = 'move' | 'card';

export interface CardLinkRow {
  id: string;
  contact_id: string;
  payment_account_id: string;
  provider_setup_id: string;
  token: string;
  agreement_text: string;
  agreed_at: Date | null;
  card_id: string | null;
  subscription_id: string | null;
  subscription_change: SubscriptionChange | null;
  expires_at: Date;
}

export async function businessName(db: ClientBase, place: Place): Promise<string> {
  return (await one<{ name: string }>(db, 'SELECT name FROM sub_accounts WHERE id = $1 AND account_id = $2', [place.subAccountId, place.accountId]))?.name ?? '';
}

export async function makeCardLink(
  context: ToolContext,
  deps: Deps,
  place: Place,
  link: { contactId: string; account: AccountRow; agreement: string | null; subscription: { id: string; change: SubscriptionChange } | null; agreed?: boolean },
): Promise<{ id: string; url: string; token: string; expiresAt: Date; setupId: string }> {
  const db = dbOf(context);
  const agreement = link.agreement ?? `I agree that ${(await businessName(db, place)) || 'this business'} may charge this card for payments I agree to.`;
  const id = uuidv7();
  let setupId: string;
  try {
    ({ setupId } = await providerOf(deps, link.account.provider).startCardSetup({ providerAccountId: link.account.provider_account_id, customer: link.contactId, idempotencyKey: `card-link:${id}` }));
  } catch (error) {
    if (error instanceof ProviderRefusal) throw invalid('paymentAccountId', `The provider cannot save a card there: ${error.message}`);
    throw error;
  }
  const token = await addPublicToken(db, { kind: CARD_LINK_KIND, expiresAt: await pageExpiry(db) });
  const made = await one<{ expires_at: Date }>(
    db,
    `INSERT INTO payments.card_links (sub_account_id, account_id, id, contact_id, payment_account_id, provider_setup_id, token, agreement_text, subscription_id, subscription_change)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING expires_at`,
    [place.subAccountId, place.accountId, id, link.contactId, link.account.id, setupId, token, agreement, link.subscription?.id ?? null, link.subscription?.change ?? null],
  );
  if (!made) throw new Error('the card link was not added');
  if (link.agreed === true) await agreeOnCardLink(db, token);
  await logRow(context, 'card-link', place, id, null);
  const expiresAt = made.expires_at;
  return { id, url: (await pageLinks(deps, place)).card(token), token, expiresAt, setupId };
}

export async function agreeOnCardLink(db: ClientBase, token: string): Promise<void> {
  const agreed = await one<{ agreed: boolean }>(db, 'SELECT payments.card_link_agree($1) AS agreed', [token]);
  if (agreed?.agreed !== true) throw new Error('the card link took no agreement');
}

export async function confirmCardSetup(deps: Deps, account: AccountRow, setupId: string, card: string, path = 'card'): Promise<{ check: PayerCheck | null }> {
  try {
    return await providerOf(deps, account.provider).confirmCardSetup({ providerAccountId: account.provider_account_id, setupId, card });
  } catch (error) {
    if (error instanceof ProviderRefusal) throw invalid(path, `The provider refused the card: ${error.message}`);
    throw error;
  }
}
