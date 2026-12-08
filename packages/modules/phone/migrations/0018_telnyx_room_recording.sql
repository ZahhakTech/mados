-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE phone.telnyx_commands
  ADD COLUMN guest_recording_armed boolean,
  ADD COLUMN recording_stop_requested boolean NOT NULL DEFAULT false;

CREATE INDEX telnyx_commands_by_reference ON phone.telnyx_commands(account_id, sub_account_id, provider_ref)
  WHERE provider_ref IS NOT NULL;
