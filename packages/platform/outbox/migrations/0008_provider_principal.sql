-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE activity_log DROP CONSTRAINT activity_log_principal_kind_check;
ALTER TABLE activity_log ADD CONSTRAINT activity_log_principal_kind_check CHECK (principal_kind IN (
  'user', 'connected-assistant', 'in-app-assistant', 'live-ai-agent', 'routine', 'workflow-ai-step', 'workflow',
  'app', 'operator', 'import', 'member', 'visitor', 'system', 'provider'));
