-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO secrets.plain_columns (relation, column_name, why, bearer) VALUES
  ('public.reviews', 'photo_url', 'The public picture of a reviewer, shown beside a review added by hand.', false),
  ('public.review_requests', 'link_url', 'The outside review page a request sent instead of ours (the settings'' custom link), public.', false),
  ('public.review_qr_codes', 'qr_url', 'The public page a review QR code opens.', false);
