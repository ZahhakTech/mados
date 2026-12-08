-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE video_testimonials
  ADD FOREIGN KEY (sub_account_id, account_id, link_secret_id) REFERENCES secrets.secrets (sub_account_id, account_id, id);
