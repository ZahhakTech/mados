// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { businessLocale } from '@mados/shared/local-time';
import { MoneyTextError, microsOfText, numberFormatOf } from '@mados/shared/money-text';
import { DEFAULT_PHONE_COUNTRY } from '@mados/shared/phone';
import type { ClientBase } from 'pg';
import { one, type Place } from './util.ts';

export async function placeCurrency(db: ClientBase, place: Place): Promise<string> {
  return (await placeCurrencySet(db, place)) ?? 'USD';
}

export async function placeCurrencySet(db: ClientBase, place: Place): Promise<string | null> {
  const row = await one<{ currency: string | null }>(db, 'SELECT currency FROM client_settings WHERE sub_account_id = $1 AND account_id = $2', [place.subAccountId, place.accountId]);
  return row?.currency ?? null;
}

export async function placeCountry(db: ClientBase, place: Place): Promise<string | null> {
  const row = await one<{ country: string | null }>(db, 'SELECT country FROM client_settings WHERE sub_account_id = $1 AND account_id = $2', [place.subAccountId, place.accountId]);
  return row?.country ?? null;
}

export async function placeLocale(db: ClientBase, place: Place): Promise<string | null> {
  const country = await placeCountry(db, place);
  if (country === null) return null;
  const row = await one<{ language: string | null }>(
    db,
    `WITH setting AS (
       SELECT o.sub_account_id, o.data ->> 'value' AS value, coalesce((o.data ->> 'locked')::boolean, false) AS locked
         FROM platform_objects o
        WHERE o.account_id = $2 AND o.kind = 'setting' AND o.deleted_at IS NULL AND o.data ->> 'key' = 'general.language'
          AND (o.sub_account_id = $1 OR o.sub_account_id IS NULL)
     ), owners AS (
       SELECT r.user_id, 0 AS rank, r.assigned_at FROM sub_account_user_roles r WHERE r.sub_account_id = $1 AND r.account_id = $2 AND r.built_in = 'owner'
       UNION ALL
       SELECT r.user_id, 1 AS rank, r.assigned_at FROM account_user_roles r WHERE r.account_id = $2 AND r.built_in = 'owner'
     )
     SELECT coalesce(
       (SELECT value FROM setting WHERE sub_account_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM setting WHERE sub_account_id IS NULL AND locked)),
       (SELECT value FROM setting WHERE sub_account_id IS NULL),
       (SELECT p.data ->> 'language' FROM owners w
          JOIN users u ON u.account_id = $2 AND u.id = w.user_id AND u.deactivated_at IS NULL
          JOIN platform_objects p ON p.account_id = $2 AND p.kind = 'preferences' AND p.user_id = w.user_id AND p.sub_account_id IS NULL AND p.deleted_at IS NULL
         WHERE p.data ->> 'language' IS NOT NULL
         ORDER BY w.rank, w.assigned_at, w.user_id LIMIT 1)
     ) AS language`,
    [place.subAccountId, place.accountId],
  );
  return businessLocale(row?.language ?? null, country);
}

export async function phoneCountry(db: ClientBase, place: Place): Promise<string> {
  return (await placeCountry(db, place)) ?? DEFAULT_PHONE_COUNTRY;
}

export async function placeMoneyText(db: ClientBase, place: Place, currency?: string): Promise<{ currency: string; read(text: string): { amountMicros: number } | { problem: string } }> {
  const row = await one<{ country: string | null; currency: string | null }>(db, 'SELECT country, currency FROM client_settings WHERE sub_account_id = $1 AND account_id = $2', [place.subAccountId, place.accountId]);
  const options = { currency: currency ?? row?.currency ?? 'USD', format: numberFormatOf(row?.country ?? null) };
  return {
    currency: options.currency,
    read(text) {
      try {
        return { amountMicros: microsOfText(text, options) };
      } catch (error) {
        if (error instanceof MoneyTextError) return { problem: error.message };
        throw error;
      }
    },
  };
}
