-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.channel_accounts', 'moves', 'The Sub-account''s Channels, conversations, messages, tickets, snippets and templates go with it.'),
  ('public.channel_handles', 'moves', 'The Sub-account''s Channels, conversations, messages, tickets, snippets and templates go with it.'),
  ('public.channel_providers', 'moves', 'The Sub-account''s Channels, conversations, messages, tickets, snippets and templates go with it.'),
  ('public.conversation_drafts', 'moves', 'The Sub-account''s Channels, conversations, messages, tickets, snippets and templates go with it.'),
  ('public.conversation_snippets', 'moves', 'The Sub-account''s Channels, conversations, messages, tickets, snippets and templates go with it.'),
  ('public.conversation_views', 'moves', 'The Sub-account''s Channels, conversations, messages, tickets, snippets and templates go with it.'),
  ('public.conversations', 'moves', 'The Sub-account''s Channels, conversations, messages, tickets, snippets and templates go with it.'),
  ('public.message_attachments', 'moves', 'The Sub-account''s Channels, conversations, messages, tickets, snippets and templates go with it.'),
  ('public.message_dispatches', 'moves', 'The Sub-account''s Channels, conversations, messages, tickets, snippets and templates go with it.'),
  ('public.messages', 'moves', 'The Sub-account''s Channels, conversations, messages, tickets, snippets and templates go with it.'),
  ('public.sla_policies', 'moves', 'The Sub-account''s Channels, conversations, messages, tickets, snippets and templates go with it.'),
  ('public.tickets', 'moves', 'The Sub-account''s Channels, conversations, messages, tickets, snippets and templates go with it.'),
  ('public.whatsapp_templates', 'moves', 'The Sub-account''s Channels, conversations, messages, tickets, snippets and templates go with it.'),
  ('public.conversation_typing', 'dropped', 'Who is typing lasts seconds; it starts again in the new Account.');
