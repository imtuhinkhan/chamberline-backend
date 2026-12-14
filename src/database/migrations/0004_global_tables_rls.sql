-- Close the global tables to everyone but the API's own roles.
-- On Supabase, every table in the public schema is reachable through its REST API with the
-- anon and authenticated roles unless row-level security is on. The tenant tables already have
-- it; these do not, and they hold password hashes, sign-in codes and refresh tokens.
-- RLS is enabled (not forced), so the owner (migrations) and chamberline_system (BYPASSRLS)
-- are unaffected. chamberline_app keeps exactly the reads it had: users, organizations, doctors.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['users','otp_codes','auth_sessions','organizations','doctors','claim_requests','doctor_medicines']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['users','organizations','doctors']
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS app_read ON %I', t);
    EXECUTE format('CREATE POLICY app_read ON %I FOR SELECT TO chamberline_app USING (true)', t);
  END LOOP;
END
$$;
--> statement-breakpoint
-- Supabase's API roles get nothing in this schema: Chamberline never uses the Supabase client
-- libraries, only its own API. Skipped where the roles do not exist (local Postgres, CI).
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I', r);
    END IF;
  END LOOP;
END
$$;
--> statement-breakpoint
-- Pin the helper's search path (Supabase advisor 0011). It only calls built-ins.
ALTER FUNCTION app_current_org() SET search_path = '';
