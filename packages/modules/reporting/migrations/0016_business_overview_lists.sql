-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

UPDATE report_dashboards d
SET widgets = (
      SELECT jsonb_agg(w ORDER BY ord)
      FROM (
        SELECT jsonb_build_object(
                 'id', gen_random_uuid(), 'type', t.type, 'title', NULL, 'metric', NULL, 'period', NULL,
                 'compare', false, 'breakdowns', '[]'::jsonb, 'filter', NULL, 'riseIsGood', true,
                 'columns', '[]'::jsonb, 'text', NULL, 'imageFileId', NULL, 'embed', NULL,
                 'layout', jsonb_build_object('x', t.x, 'y', 0, 'w', 4, 'h', 4)) AS w,
               t.ord
        FROM (VALUES ('upcoming-bookings', 0, 0), ('unread-conversations', 4, 1), ('my-tasks', 8, 2)) AS t(type, x, ord)
        UNION ALL
        SELECT jsonb_set(e.w, '{layout,y}', to_jsonb(coalesce((e.w #>> '{layout,y}')::int, 0) + 4)), 3 + e.i
        FROM jsonb_array_elements(d.widgets) WITH ORDINALITY AS e(w, i)
      ) parts
    ),
    version = d.version + 1
WHERE d.deleted_at IS NULL
  AND d.name = 'Business overview'
  AND jsonb_array_length(d.widgets) <= 57
  AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(d.widgets) AS e(w)
    WHERE e.w ->> 'type' IN ('upcoming-bookings', 'unread-conversations', 'my-tasks')
  );
