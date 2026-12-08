-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE membership_portals (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9]{20,40}$'),
  settings jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(settings) = 'object'),
  published boolean NOT NULL DEFAULT false,
  published_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id),
  UNIQUE (slug),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);

CREATE TABLE membership_objects (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind ~ '^[a-z][a-z-]{1,40}$'),
  parent_id uuid,
  position integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'draft' CHECK (status ~ '^[a-z][a-z-]{1,30}$'),
  name text NOT NULL DEFAULT '',
  data jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(data) = 'object'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id),
  FOREIGN KEY (sub_account_id, account_id, parent_id) REFERENCES membership_objects (sub_account_id, account_id, id)
);
CREATE INDEX membership_objects_live ON membership_objects (sub_account_id, kind, parent_id, position) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX membership_communities_named ON membership_objects (sub_account_id, account_id, lower(name)) WHERE kind = 'community' AND deleted_at IS NULL;

CREATE TABLE membership_members (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('invited', 'active', 'removed', 'deleted')),
  invited_at timestamptz,
  invited_by jsonb,
  joined_at timestamptz,
  removed_at timestamptz,
  subject text,
  profile jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(profile) = 'object'),
  permission_version bigint NOT NULL DEFAULT 1 CHECK (permission_version > 0),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, contact_id),
  FOREIGN KEY (sub_account_id, account_id, contact_id) REFERENCES records (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX membership_members_contact ON membership_members (contact_id);
CREATE INDEX membership_members_listed ON membership_members (sub_account_id, status, created_at);

CREATE TABLE membership_entitlements (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  contact_id uuid NOT NULL,
  offer_id uuid,
  item_kind text CHECK (item_kind IS NULL OR item_kind IN ('course', 'community', 'channel', 'page', 'event', 'file')),
  item_id uuid,
  source text NOT NULL CHECK (source IN ('hand', 'purchase', 'workflow', 'import', 'store', 'level', 'app')),
  source_ref text,
  plan_id uuid,
  granted_by jsonb NOT NULL DEFAULT '{}'::jsonb,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz,
  ended_at timestamptz,
  ended_reason text CHECK (ended_reason IS NULL OR ended_reason IN ('revoked', 'expired', 'refunded', 'removed', 'deleted', 'cancelled')),
  surfaces jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(surfaces) = 'object'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, contact_id) REFERENCES records (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, offer_id) REFERENCES membership_objects (sub_account_id, account_id, id),
  CHECK ((offer_id IS NULL) <> (item_id IS NULL)),
  CHECK ((item_id IS NULL) = (item_kind IS NULL)),
  CHECK ((ended_at IS NULL) = (ended_reason IS NULL))
);
CREATE UNIQUE INDEX membership_entitlements_one_live ON membership_entitlements (sub_account_id, account_id, contact_id, coalesce(offer_id, item_id)) WHERE ended_at IS NULL;
CREATE INDEX membership_entitlements_offer ON membership_entitlements (sub_account_id, offer_id) WHERE ended_at IS NULL;

CREATE TABLE membership_progress (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  contact_id uuid NOT NULL,
  lesson_id uuid NOT NULL,
  course_id uuid NOT NULL,
  completed_at timestamptz,
  position_seconds integer NOT NULL DEFAULT 0 CHECK (position_seconds >= 0),
  unlocked_early_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, contact_id, lesson_id),
  UNIQUE (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, contact_id) REFERENCES records (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, lesson_id) REFERENCES membership_objects (sub_account_id, account_id, id)
);
CREATE INDEX membership_progress_course ON membership_progress (sub_account_id, course_id, contact_id);

CREATE TABLE membership_completions (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  course_id uuid NOT NULL,
  completed_at timestamptz NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, contact_id, course_id),
  FOREIGN KEY (sub_account_id, account_id, contact_id) REFERENCES records (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, course_id) REFERENCES membership_objects (sub_account_id, account_id, id)
);

CREATE TABLE membership_attempts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  contact_id uuid NOT NULL,
  course_id uuid NOT NULL,
  lesson_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('quiz', 'assignment')),
  attempt integer NOT NULL CHECK (attempt > 0),
  answers jsonb NOT NULL DEFAULT '{}'::jsonb,
  score_percent integer CHECK (score_percent IS NULL OR score_percent BETWEEN 0 AND 100),
  passed boolean,
  status text NOT NULL CHECK (status IN ('marked', 'submitted', 'approved', 'rejected')),
  key_version integer,
  review jsonb,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, contact_id, lesson_id, kind, attempt),
  FOREIGN KEY (sub_account_id, account_id, contact_id) REFERENCES records (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, lesson_id) REFERENCES membership_objects (sub_account_id, account_id, id)
);

CREATE TABLE membership_videos (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  status text NOT NULL CHECK (status IN ('uploading', 'processing', 'ready', 'failed')),
  failure text,
  content_type text NOT NULL DEFAULT 'application/octet-stream',
  size_bytes bigint NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  storage_prefix text NOT NULL,
  duration_seconds numeric(12, 3),
  renditions jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(renditions) = 'array'),
  thumbnail text,
  captions jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(captions) = 'array'),
  job_attempts integer NOT NULL DEFAULT 0,
  job_started_at timestamptz,
  job_finished_at timestamptz,
  uploaded_by jsonb,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id) REFERENCES sub_accounts (id, account_id)
);
CREATE INDEX membership_videos_live ON membership_videos (sub_account_id, created_at) WHERE deleted_at IS NULL;
CREATE INDEX membership_videos_waiting ON membership_videos (created_at) WHERE status = 'processing';

CREATE TABLE membership_watch_events (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  video_id uuid NOT NULL,
  lesson_id uuid,
  contact_id uuid,
  session text NOT NULL CHECK (session ~ '^[A-Za-z0-9_-]{8,64}$'),
  kind text NOT NULL CHECK (kind IN ('play', 'progress', 'seek', 'ended')),
  position_seconds numeric(12, 3) NOT NULL CHECK (position_seconds >= 0),
  at timestamptz NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, video_id) REFERENCES membership_videos (sub_account_id, account_id, id)
);
CREATE INDEX membership_watch_events_video ON membership_watch_events (sub_account_id, video_id, session, at);
CREATE INDEX membership_watch_events_contact ON membership_watch_events (sub_account_id, contact_id) WHERE contact_id IS NOT NULL;

CREATE TABLE membership_group_members (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  community_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('requested', 'active', 'left', 'banned', 'declined')),
  answers jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(answers) = 'array'),
  terms_accepted_at timestamptz,
  joined_at timestamptz,
  left_at timestamptz,
  welcomed_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, community_id, contact_id),
  FOREIGN KEY (sub_account_id, account_id, contact_id) REFERENCES records (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, community_id) REFERENCES membership_objects (sub_account_id, account_id, id)
);
CREATE INDEX membership_group_members_contact ON membership_group_members (sub_account_id, contact_id);

CREATE TABLE membership_links (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  contact_id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('invite', 'sign-in', 'reset', 'delete')),
  link_sha256 text NOT NULL CHECK (link_sha256 ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (link_sha256),
  FOREIGN KEY (sub_account_id, account_id, contact_id) REFERENCES records (sub_account_id, account_id, id)
);
CREATE INDEX membership_links_contact ON membership_links (sub_account_id, contact_id, purpose) WHERE used_at IS NULL;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['membership_portals', 'membership_objects', 'membership_members', 'membership_entitlements', 'membership_progress', 'membership_completions', 'membership_links', 'membership_attempts', 'membership_videos', 'membership_watch_events', 'membership_group_members'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY migrator_all ON %I TO mados_migrator USING (true) WITH CHECK (true)', t);
    EXECUTE format(
      'CREATE POLICY app_in_scope ON %I TO mados_app
         USING (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))
         WITH CHECK (account_id = tenancy.account_id() AND sub_account_id = ANY (tenancy.sub_account_ids()))',
      t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE ON membership_portals, membership_objects, membership_members, membership_entitlements, membership_progress, membership_completions, membership_links, membership_attempts, membership_videos, membership_watch_events, membership_group_members TO mados_app;

CREATE FUNCTION memberships_portal_for(p_sub uuid, p_account uuid) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  v_slug text := substr(replace(gen_random_uuid()::text, '-', ''), 1, 24);
BEGIN
  IF EXISTS (SELECT 1 FROM public.membership_portals WHERE sub_account_id = p_sub AND account_id = p_account) THEN
    RETURN;
  END IF;
  INSERT INTO public.membership_portals (sub_account_id, account_id, id, slug) VALUES (p_sub, p_account, gen_random_uuid(), v_slug);
  INSERT INTO tenancy.public_tokens (sub_account_id, account_id, kind, token_sha256)
    VALUES (p_sub, p_account, 'memberships.portal', tenancy.public_token_sha256(v_slug));
END
$$;
REVOKE ALL ON FUNCTION memberships_portal_for(uuid, uuid) FROM PUBLIC;

CREATE FUNCTION memberships_sub_account_made() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  PERFORM public.memberships_portal_for(NEW.id, NEW.account_id);
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION memberships_sub_account_made() FROM PUBLIC;

CREATE TRIGGER memberships_portal AFTER INSERT ON sub_accounts FOR EACH ROW EXECUTE FUNCTION memberships_sub_account_made();

SELECT memberships_portal_for(s.id, s.account_id) FROM sub_accounts s;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.membership_portals', 'moves', 'The Sub-account''s Client portal goes with it.'),
  ('public.membership_objects', 'moves', 'The Sub-account''s Offers, courses, communities and the rest of its portal go with it.'),
  ('public.membership_members', 'moves', 'The Sub-account''s Members are its Contacts, which go with it.'),
  ('public.membership_entitlements', 'moves', 'What its Members hold goes with the Sub-account.'),
  ('public.membership_progress', 'moves', 'Its Members'' course progress goes with the Sub-account.'),
  ('public.membership_completions', 'moves', 'Its Members'' completed courses go with the Sub-account.'),
  ('public.membership_links', 'moves', 'Its Members'' unused sign-in links go with the Sub-account.'),
  ('public.membership_attempts', 'moves', 'Its Members'' quiz attempts and assignments go with the Sub-account.'),
  ('public.membership_videos', 'moves', 'The Sub-account''s videos go with it; their files stay under its path in storage.'),
  ('public.membership_watch_events', 'moves', 'Its Members'' watch history goes with the Sub-account.'),
  ('public.membership_group_members', 'moves', 'Who is in its community groups goes with the Sub-account.');
