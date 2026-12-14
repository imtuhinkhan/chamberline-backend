-- Prescriptions are tenant data: the app role reads and writes them only inside its organization.
-- Rows are never deleted: a draft is discarded by status, a final one is replaced by an amendment.
GRANT SELECT, INSERT, UPDATE ON prescriptions TO chamberline_app;
--> statement-breakpoint
ALTER TABLE prescriptions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE prescriptions FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS tenant_isolation ON prescriptions;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON prescriptions TO chamberline_app
  USING (org_id = app_current_org()) WITH CHECK (org_id = app_current_org());
--> statement-breakpoint
-- doctor_medicines holds no patient data and follows the doctor across organizations, so only the
-- system role touches it, always filtered to the calling doctor's own id.
REVOKE ALL ON doctor_medicines FROM chamberline_app;
--> statement-breakpoint
-- Walk-ins made before arrival tracking were at the centre when their serial was made.
UPDATE serials SET arrived_at = created_at WHERE source = 'walk_in' AND arrived_at IS NULL;
