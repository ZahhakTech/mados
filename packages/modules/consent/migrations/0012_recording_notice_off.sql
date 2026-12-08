-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE consent_settings SET settings = jsonb_set(settings, '{recordingNotice,value}', '""'::jsonb)
 WHERE settings -> 'recordingNotice' ->> 'value' = 'This call may be recorded and transcribed. Say "stop recording" at any time and we will stop.';
