-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

DROP TRIGGER membership_entitlements_moved ON membership_entitlements;
CREATE TRIGGER membership_entitlements_moved AFTER UPDATE OF ended_at, ends_at, starts_at ON membership_entitlements
  FOR EACH ROW EXECUTE FUNCTION memberships_entitlement_moved();
