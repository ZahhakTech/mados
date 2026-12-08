-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO secrets.plain_columns (relation, column_name, why, bearer)
VALUES ('public.plan_subscriptions', 'restart_checkout_url',
  'The provider address reopens a specific pending checkout. The authorized subscription manager may retrieve the same page until it expires.', true);
