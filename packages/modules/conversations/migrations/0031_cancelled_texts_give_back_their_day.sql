-- Copyright (c) 2026 Hachly Limited and contributors
-- SPDX-License-Identifier: AGPL-3.0-only
-- Additional terms: see LICENSE-EXCEPTION.md and NOTICE

CREATE FUNCTION public.conversations_dispatch_follows_message() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF NEW.status = 'cancelled' THEN
    UPDATE public.message_dispatches d SET state = 'cancelled'
     WHERE d.sub_account_id = NEW.sub_account_id AND d.account_id = NEW.account_id AND d.message_id = NEW.id AND d.state = 'pending';
  ELSIF OLD.status = 'cancelled' AND NEW.status = 'scheduled' THEN
    UPDATE public.message_dispatches d SET state = 'pending'
     WHERE d.sub_account_id = NEW.sub_account_id AND d.account_id = NEW.account_id AND d.message_id = NEW.id AND d.state = 'cancelled'
       AND d.outcome IS NULL AND d.settled_at IS NULL;
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.conversations_dispatch_follows_message() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.conversations_dispatch_follows_message() TO mados_app;

CREATE TRIGGER messages_dispatch_follows AFTER UPDATE OF status ON messages
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND (OLD.status = 'cancelled' OR NEW.status = 'cancelled'))
  EXECUTE FUNCTION public.conversations_dispatch_follows_message();
