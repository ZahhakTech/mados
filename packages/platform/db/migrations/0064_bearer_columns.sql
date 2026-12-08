-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

ALTER TABLE secrets.plain_columns ADD COLUMN bearer boolean NOT NULL DEFAULT true;

UPDATE secrets.plain_columns SET bearer = false WHERE relation = 'tenancy.public_tokens' AND column_name = 'token_sha256';

INSERT INTO secrets.plain_columns (relation, column_name, why, bearer) VALUES
  ('billing.plans', 'code_sha256', 'The SHA-256 of the code that offers a hidden Plan; a short code''s hash gives it away, so it is a bearer value.', true),
  ('payments.gift_cards', 'code', 'A gift card''s code spends it, like cash: only its issue shows it, once.', true),
  ('phone.verification_attempts', 'code_hash', 'The hash of a texted verification code; a short code''s hash gives it away, so it is a bearer value.', true),
  ('public.ai_agent_codes', 'code_hash', 'The hash of a one-time code a Live AI agent sends to verify a caller; a short code''s hash gives it away, so it is a bearer value.', true),
  ('payments.coupons', 'code', 'The code a business hands out for a discount; it only discounts what its owner chose.', false),
  ('payments.checkouts', 'coupon_code', 'The coupon code a buyer typed, which only discounts what its owner chose.', false),
  ('payments.orders', 'coupon_code', 'The coupon code an order used, which only discounts what its owner chose.', false),
  ('payments.subscriptions', 'coupon_code', 'The coupon code a subscription used, which only discounts what its owner chose.', false),
  ('public.plan_signups', 'coupon_code', 'The coupon code a sign-up used, which only discounts what its owner chose.', false),
  ('public.links', 'code', 'A short link''s public code, which its address carries for anyone to follow.', false),
  ('wallet.ledger_account', 'code', 'A ledger account''s name in the chart of accounts.', false),
  ('payments.checkouts', 'return_url', 'Where a buyer goes back to after paying.', false),
  ('public.affiliate_programs', 'landing_url', 'The page an affiliate''s links lead to.', false),
  ('public.ai_knowledge_pages', 'url', 'A public web page a knowledge base read.', false),
  ('public.brand_settings', 'help_url', 'A Brand''s help page.', false),
  ('public.campaign_targets', 'url', 'The page a Campaign points to.', false),
  ('public.channel_providers', 'webhook_url', 'Where we send a custom Channel''s messages; the provider checks our signature (its signing secret is in the secrets store).', false),
  ('public.email_events', 'url', 'The link a recipient clicked in an email.', false),
  ('public.email_rss_campaigns', 'feed_url', 'The public feed an RSS email reads.', false),
  ('public.email_senders', 'photo_url', 'A sender''s public photo.', false),
  ('public.link_wallet_passes', 'logo_url', 'A wallet pass''s public logo.', false),
  ('public.link_wallet_passes', 'url', 'The public page a wallet pass links to.', false),
  ('public.links', 'fallback_url', 'Where a short link goes when no rule matches.', false),
  ('public.review_sources', 'report_url', 'A review site''s public report page.', false),
  ('public.review_sources', 'review_url', 'A review site''s public page for leaving a review.', false),
  ('public.sites_captured_forms', 'page_url', 'The page a captured form was on.', false),
  ('public.sites_form_checkouts', 'page_url', 'The page a form''s checkout was on.', false),
  ('public.sites_submissions', 'page_url', 'The page a form was submitted on.', false),
  ('public.social_feeds', 'url', 'A public feed a social post is made from.', false),
  ('public.workflow_credentials', 'refresh_url', 'The address an OAuth 2 token is refreshed at; the refresh token itself is in the secrets store.', false),
  ('public.workflow_versions', 'pins', 'The email template versions a workflow version''s send steps pin; nothing secret.', false)
ON CONFLICT (relation, column_name) DO NOTHING;
