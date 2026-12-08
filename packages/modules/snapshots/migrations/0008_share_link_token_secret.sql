-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO activity_secret_fields (record_kind, field, why) VALUES
  ('snapshot-share-link', 'token', 'A share link''s token opens the shared Snapshot for whoever holds it.');
SELECT activity_hide_secret_fields('snapshot-share-link');
