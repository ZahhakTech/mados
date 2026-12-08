-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE public.platform_notifications ADD COLUMN record_kind text CHECK (record_kind IS NULL OR btrim(record_kind) <> '');
ALTER TABLE public.platform_inbox ADD COLUMN record_kind text CHECK (record_kind IS NULL OR btrim(record_kind) <> '');
