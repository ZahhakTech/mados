-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE TABLE membership_posts (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  community_id uuid,
  channel_id uuid,
  lesson_id uuid,
  parent_id uuid,
  kind text NOT NULL CHECK (kind IN ('post', 'comment')),
  author_kind text NOT NULL CHECK (author_kind IN ('member', 'user')),
  author_id uuid NOT NULL,
  body text NOT NULL DEFAULT '',
  poll jsonb,
  attachments jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(attachments) = 'array'),
  mentions jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(mentions) = 'array'),
  mature boolean NOT NULL DEFAULT false,
  pinned boolean NOT NULL DEFAULT false,
  comments_closed boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'visible' CHECK (status IN ('visible', 'held', 'hidden', 'removed')),
  held_reason text,
  hidden_neutral_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  search tsvector GENERATED ALWAYS AS (to_tsvector('simple', body)) STORED,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, community_id) REFERENCES membership_objects (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, channel_id) REFERENCES membership_objects (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, lesson_id) REFERENCES membership_objects (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, parent_id) REFERENCES membership_posts (sub_account_id, account_id, id),
  CHECK ((kind = 'post') = (parent_id IS NULL AND lesson_id IS NULL)),
  CHECK (kind = 'comment' OR channel_id IS NOT NULL)
);
CREATE INDEX membership_posts_channel ON membership_posts (sub_account_id, channel_id, created_at) WHERE deleted_at IS NULL;
CREATE INDEX membership_posts_parent ON membership_posts (sub_account_id, parent_id, created_at) WHERE deleted_at IS NULL;
CREATE INDEX membership_posts_lesson ON membership_posts (sub_account_id, lesson_id, created_at) WHERE deleted_at IS NULL;
CREATE INDEX membership_posts_author ON membership_posts (sub_account_id, author_id);
CREATE INDEX membership_posts_search ON membership_posts USING gin (search);

CREATE TABLE membership_reactions (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  post_id uuid NOT NULL,
  by_id uuid NOT NULL,
  emoji text NOT NULL CHECK (char_length(emoji) BETWEEN 1 AND 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, post_id, by_id),
  FOREIGN KEY (sub_account_id, account_id, post_id) REFERENCES membership_posts (sub_account_id, account_id, id)
);

CREATE TABLE membership_votes (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  post_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  choice integer NOT NULL CHECK (choice >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, post_id, contact_id),
  FOREIGN KEY (sub_account_id, account_id, post_id) REFERENCES membership_posts (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, contact_id) REFERENCES records (sub_account_id, account_id, id)
);

CREATE TABLE membership_dms (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  from_kind text NOT NULL DEFAULT 'member' CHECK (from_kind IN ('member', 'user')),
  from_contact_id uuid NOT NULL,
  to_contact_id uuid NOT NULL,
  community_id uuid,
  body text NOT NULL CHECK (btrim(body) <> ''),
  attachments jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(attachments) = 'array'),
  delivered boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, to_contact_id) REFERENCES records (sub_account_id, account_id, id)
);
CREATE INDEX membership_dms_pair ON membership_dms (sub_account_id, least(from_contact_id, to_contact_id), greatest(from_contact_id, to_contact_id), created_at);

CREATE TABLE membership_reports (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  reporter_id uuid NOT NULL,
  community_id uuid,
  target_kind text NOT NULL CHECK (target_kind IN ('post', 'member', 'dm')),
  target_id uuid NOT NULL,
  reason text NOT NULL CHECK (reason IN ('harassment', 'spam', 'hate', 'violence', 'sexual', 'self-harm', 'other')),
  note text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'dismissed', 'actioned')),
  decision jsonb,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, reporter_id, target_kind, target_id),
  FOREIGN KEY (sub_account_id, account_id, reporter_id) REFERENCES records (sub_account_id, account_id, id)
);
CREATE INDEX membership_reports_open ON membership_reports (sub_account_id, created_at) WHERE status = 'open';

CREATE TABLE membership_blocks (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  blocker_id uuid NOT NULL,
  blocked_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, blocker_id, blocked_id),
  FOREIGN KEY (sub_account_id, account_id, blocker_id) REFERENCES records (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, blocked_id) REFERENCES records (sub_account_id, account_id, id),
  CHECK (blocker_id <> blocked_id)
);

CREATE TABLE membership_points (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  contact_id uuid NOT NULL,
  points integer NOT NULL,
  reason text NOT NULL CHECK (reason IN ('post', 'comment', 'reaction-received', 'lesson-completed', 'quiz-passed', 'adjustment')),
  ref text NOT NULL,
  community_id uuid,
  note text,
  by_principal jsonb,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (sub_account_id, account_id, contact_id, reason, ref),
  FOREIGN KEY (sub_account_id, account_id, contact_id) REFERENCES records (sub_account_id, account_id, id)
);
CREATE INDEX membership_points_contact ON membership_points (sub_account_id, contact_id, created_at);
CREATE INDEX membership_points_when ON membership_points (sub_account_id, created_at);

CREATE TABLE membership_badge_awards (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  badge_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('rule', 'hand', 'workflow')),
  awarded_by jsonb,
  awarded_at timestamptz NOT NULL,
  expires_at timestamptz,
  revoked_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, badge_id) REFERENCES membership_objects (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, contact_id) REFERENCES records (sub_account_id, account_id, id)
);
CREATE UNIQUE INDEX membership_badge_awards_once ON membership_badge_awards (sub_account_id, account_id, badge_id, contact_id) WHERE revoked_at IS NULL;

CREATE TABLE membership_rsvps (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  event_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  answer text NOT NULL CHECK (answer IN ('going', 'maybe', 'not-going')),
  reminders boolean NOT NULL DEFAULT true,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sub_account_id, account_id, event_id, contact_id),
  FOREIGN KEY (sub_account_id, account_id, event_id) REFERENCES membership_objects (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, contact_id) REFERENCES records (sub_account_id, account_id, id)
);

CREATE TABLE membership_certificates (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  template_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  number text NOT NULL CHECK (number ~ '^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$'),
  holder_name text NOT NULL,
  title text NOT NULL,
  course_id uuid,
  source text NOT NULL CHECK (source IN ('course', 'quiz', 'hand', 'workflow')),
  issued_by jsonb,
  issued_at timestamptz NOT NULL,
  expires_at timestamptz,
  reminder_sent_at timestamptz,
  revoked_at timestamptz,
  fields jsonb NOT NULL DEFAULT '{}'::jsonb,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (number),
  FOREIGN KEY (sub_account_id, account_id, template_id) REFERENCES membership_objects (sub_account_id, account_id, id),
  FOREIGN KEY (sub_account_id, account_id, contact_id) REFERENCES records (sub_account_id, account_id, id)
);
CREATE INDEX membership_certificates_contact ON membership_certificates (sub_account_id, contact_id);

CREATE TABLE membership_live_sessions (
  sub_account_id uuid NOT NULL,
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  community_id uuid,
  event_id uuid,
  room text NOT NULL,
  title text NOT NULL,
  status text NOT NULL CHECK (status IN ('live', 'ended')),
  host_user_id uuid NOT NULL,
  recording boolean NOT NULL DEFAULT false,
  recording_started_at timestamptz,
  recording_video_id uuid,
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (sub_account_id, account_id, id),
  UNIQUE (room)
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['membership_posts', 'membership_reactions', 'membership_votes', 'membership_dms', 'membership_reports', 'membership_blocks', 'membership_points',
    'membership_badge_awards', 'membership_rsvps', 'membership_certificates', 'membership_live_sessions'] LOOP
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

GRANT SELECT, INSERT, UPDATE ON membership_posts, membership_dms, membership_reports, membership_points, membership_badge_awards, membership_rsvps, membership_certificates, membership_live_sessions TO mados_app;
GRANT DELETE ON membership_certificates TO mados_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON membership_reactions, membership_votes, membership_blocks TO mados_app;
GRANT DELETE ON membership_group_members, membership_points TO mados_app;

INSERT INTO tenancy.move_rules (relation, rule, why) VALUES
  ('public.membership_posts', 'moves', 'The Sub-account''s community posts and comments go with it.'),
  ('public.membership_reactions', 'moves', 'Reactions go with the posts they are on.'),
  ('public.membership_votes', 'moves', 'Poll votes go with the polls they are on.'),
  ('public.membership_dms', 'moves', 'Its Members'' direct messages go with the Sub-account.'),
  ('public.membership_reports', 'moves', 'Reports on its communities go with the Sub-account.'),
  ('public.membership_blocks', 'moves', 'Its Members'' blocks go with the Sub-account.'),
  ('public.membership_points', 'moves', 'Its Members'' points go with the Sub-account.'),
  ('public.membership_badge_awards', 'moves', 'Its Members'' badges go with the Sub-account.'),
  ('public.membership_rsvps', 'moves', 'Its Members'' event answers go with the Sub-account.'),
  ('public.membership_certificates', 'moves', 'Certificates it issued go with the Sub-account.'),
  ('public.membership_live_sessions', 'moves', 'Its live sessions go with the Sub-account.');
