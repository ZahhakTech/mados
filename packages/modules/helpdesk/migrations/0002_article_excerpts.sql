-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE help_articles ADD COLUMN excerpt text GENERATED ALWAYS AS (left(body_text, 201)) STORED;
CREATE INDEX help_articles_home ON help_articles (sub_account_id, lower(category), lower(title), id) WHERE deleted_at IS NULL AND status = 'published';
