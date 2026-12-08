-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE phone.telnyx_call_legs ADD COLUMN recording_stop_requested boolean NOT NULL DEFAULT false;
