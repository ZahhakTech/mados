-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.email_blocks', 'moves', 'The Sub-account''s sending domains, senders, mailboxes, templates, messages, events and settings go with it.'),
  ('public.email_domains', 'moves', 'The Sub-account''s sending domains, senders, mailboxes, templates, messages, events and settings go with it.'),
  ('public.email_events', 'moves', 'The Sub-account''s sending domains, senders, mailboxes, templates, messages, events and settings go with it.'),
  ('public.email_mailboxes', 'moves', 'The Sub-account''s sending domains, senders, mailboxes, templates, messages, events and settings go with it.'),
  ('public.email_messages', 'moves', 'The Sub-account''s sending domains, senders, mailboxes, templates, messages, events and settings go with it.'),
  ('public.email_preferences', 'moves', 'The Sub-account''s sending domains, senders, mailboxes, templates, messages, events and settings go with it.'),
  ('public.email_reply_settings', 'moves', 'The Sub-account''s sending domains, senders, mailboxes, templates, messages, events and settings go with it.'),
  ('public.email_senders', 'moves', 'The Sub-account''s sending domains, senders, mailboxes, templates, messages, events and settings go with it.'),
  ('public.email_suppressions', 'moves', 'The Sub-account''s sending domains, senders, mailboxes, templates, messages, events and settings go with it.'),
  ('public.email_templates', 'moves', 'The Sub-account''s sending domains, senders, mailboxes, templates, messages, events and settings go with it.'),
  ('public.email_user_defaults', 'moves', 'The Sub-account''s sending domains, senders, mailboxes, templates, messages, events and settings go with it.'),
  ('public.email_validation_settings', 'moves', 'The Sub-account''s sending domains, senders, mailboxes, templates, messages, events and settings go with it.'),
  ('public.email_validations', 'moves', 'The Sub-account''s sending domains, senders, mailboxes, templates, messages, events and settings go with it.');
