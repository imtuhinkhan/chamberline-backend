-- Roles and row-level security.
-- chamberline_app: the API's everyday role. Bound by RLS: it only sees rows whose org_id
--   matches the transaction setting app.org_id, which the API sets per request.
-- chamberline_system: narrow platform jobs (sign-up, claiming, public patient page, billing runs).
--   It bypasses RLS, so only a few audited code paths use it.
-- Roles are created NOLOGIN here; scripts/setup-local-db.sh (or the server's init script)
-- gives them LOGIN and passwords.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chamberline_app') THEN
    CREATE ROLE chamberline_app NOLOGIN NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chamberline_system') THEN
    CREATE ROLE chamberline_system NOLOGIN BYPASSRLS;
  END IF;
END
$$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO chamberline_app, chamberline_system;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO chamberline_system;
--> statement-breakpoint
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO chamberline_app, chamberline_system;
--> statement-breakpoint
-- The app role reads global directory tables but writes them only through the system role.
GRANT SELECT ON users, organizations, doctors TO chamberline_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON chambers, memberships, schedules, sessions, patients, serials, consents TO chamberline_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON audit_log TO chamberline_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app_current_org() RETURNS uuid
  LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('app.org_id', true), '')::uuid $$;
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['chambers','memberships','schedules','sessions','patients','serials','consents','audit_log']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I TO chamberline_app USING (org_id = app_current_org()) WITH CHECK (org_id = app_current_org())',
      t
    );
  END LOOP;
END
$$;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO chamberline_system;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO chamberline_app, chamberline_system;
