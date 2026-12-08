-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

SELECT activity_hide_relation_secrets(kind, relation)
  FROM (VALUES
    ('snapshot', 'public.snapshots'),
    ('snapshot-version', 'public.snapshot_versions'),
    ('snapshot-job', 'public.snapshot_jobs'),
    ('snapshot-applied', 'public.snapshot_applied'),
    ('snapshot-share-link', 'public.snapshot_share_links'),
    ('snapshot-purchase', 'public.snapshot_purchases')
  ) AS t(kind, relation);
