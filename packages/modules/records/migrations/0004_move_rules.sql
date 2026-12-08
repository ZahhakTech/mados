-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.bulk_job_items', 'moves', 'The Sub-account''s Records'' shared state, settings and files go with it.'),
  ('public.bulk_jobs', 'moves', 'The Sub-account''s Records'' shared state, settings and files go with it.'),
  ('public.conversation_links', 'moves', 'The Sub-account''s Records'' shared state, settings and files go with it.'),
  ('public.field_definitions', 'moves', 'The Sub-account''s Records'' shared state, settings and files go with it.'),
  ('public.field_folders', 'moves', 'The Sub-account''s Records'' shared state, settings and files go with it.'),
  ('public.link_labels', 'moves', 'The Sub-account''s Records'' shared state, settings and files go with it.'),
  ('public.owned_files', 'moves', 'The Sub-account''s Records'' shared state, settings and files go with it.'),
  ('public.record_file_blobs', 'moves', 'The Sub-account''s Records'' shared state, settings and files go with it.'),
  ('public.record_file_folders', 'moves', 'The Sub-account''s Records'' shared state, settings and files go with it.'),
  ('public.record_files', 'moves', 'The Sub-account''s Records'' shared state, settings and files go with it.'),
  ('public.record_followers', 'moves', 'The Sub-account''s Records'' shared state, settings and files go with it.'),
  ('public.record_links', 'moves', 'The Sub-account''s Records'' shared state, settings and files go with it.'),
  ('public.record_note_records', 'moves', 'The Sub-account''s Records'' shared state, settings and files go with it.'),
  ('public.record_notes', 'moves', 'The Sub-account''s Records'' shared state, settings and files go with it.'),
  ('public.record_state', 'moves', 'The Sub-account''s Records'' shared state, settings and files go with it.'),
  ('public.record_tags', 'moves', 'The Sub-account''s Records'' shared state, settings and files go with it.'),
  ('public.smart_lists', 'moves', 'The Sub-account''s Records'' shared state, settings and files go with it.'),
  ('public.tags', 'moves', 'The Sub-account''s Records'' shared state, settings and files go with it.');
