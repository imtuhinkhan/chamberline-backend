# Progress

Newest first. Update after every finished task.

## 2026-12-15: proposed fix, row-level security on the global tables (branch `fix/rls-global-tables`)

Proposed, not merged or applied
- Supabase's security advisor flags `users`, `otp_codes`, `auth_sessions`, `organizations`, `doctors` and `claim_requests` as readable and writable by anyone with the project's anon key, because row-level security is off on them. `doctor_medicines` from the branch below would join that list.
- Migration `0004_global_tables_rls` turns row-level security on for all seven, gives `chamberline_app` read-only policies on `users`, `organizations` and `doctors` (the reads it already had), removes every grant from Supabase's `anon` and `authenticated` roles (skipped where those roles don't exist), and pins `app_current_org()`'s search path.
- Checked: unit 17/17, e2e 14/14 including a new test that fails if any table has row-level security off; a scratch database with Supabase-style roles ended with no `anon`/`authenticated` grants.
- Lands after `feature/patients-appointments-prescriptions` (it is built on that branch). Run `npm run db:migrate` once both are merged.

## 2026-12-14: patients, appointments, queue additions and prescriptions (API)

Done
- Migrations `0002_patients_queue_prescriptions` and `0003_clinical_rls`: `serials.arrived_at`, `sessions.last_call_at`, `patients.updated_at`, new `prescriptions` (tenant, row-level security) and `doctor_medicines` tables. Existing walk-ins are back-filled as arrived.
- Patients module: `GET /patients` (search by name or any phone format, filter by doctor, paged, visit count and last visit), `GET /patients/lookup` (moved from the queue module), `GET/PATCH /patients/:id` (profile, consent, visits, upcoming bookings), `POST /patients`, `GET /patients/export.csv` (admins, audited, formula-safe), consent give and withdraw. Doctor-only members see only their own patients.
- Appointments: `GET /sittings/bookable` (generates the next days' sittings from the weekly schedules), `GET /appointments` (bookings from today on), booking through the existing serial endpoint with `source: phone` and `notify`, `POST /serials/:id/move` to another sitting (locks both sessions in id order), sittings on past days refuse new serials. Booking SMS now says the day, the centre and "come by about" time.
- Queue desk additions: check-in (`POST /serials/:id/arrive`), recall (`POST /sessions/:id/recall`, the TV gets `lastCallAt` to flash), calling a booked patient marks them arrived, `notify: false` to skip the SMS.
- Prescriptions: encrypted content (AES-256-GCM, `CLINICAL_DATA_KEY`), drafts for the author only, finalize with a sanity check, locked versions and amendments, prescription per serial, patient prescription list with one-line summaries, view audit, the doctor's medicine shortlist for autocomplete. Consent is required first.
- Seed: a doctor login (01811000002 / chamberline), bookings for the next days, a finalized prescription for Rahim Uddin.
- Drafts save against a lenient schema (half-typed medicine rows, "120/") so the web app can autosave while the doctor types; finalize re-checks strictly and answers 400 with the fields to fix.
- Tests: 13 e2e scenarios (patients, bookings and moves, recall, the whole prescription life cycle incl. encryption at rest and cross-centre checks) and 17 unit tests, all passing. Build passes.

To do on deploy
- Set `CLINICAL_DATA_KEY` (openssl rand -base64 32) on every API server and keep it out of database backups.
- Run `npm run db:migrate` on the Supabase dev database (not done from here).

Next
- Server-made Bangla prescription PDFs (Gotenberg) and an SMS link for the patient to download their own prescription.
- Public booking from the doctor and centre pages (designs exist: `/dr/slug`), with an SMS code.
- Patient merge (same person registered twice).
- A medicine catalog to seed autocomplete once the source is chosen.

## 2026-12-13: share links and custom domains (paused for design)

Paused
- Tuhin asked for every page to be designed in Figma first, so this build is on hold until he approves the designs.
- Saved so far: readable slug helper for public links (`src/common/slug.ts`, `/dr/farhana-rahman`, `/c/green-life-diagnostic`) with unit tests. Nothing else of this feature is in the code yet.
- Still to build once designs are approved: doctor and centre booking pages with SMS-code booking, Share page with QR code, custom domains (DNS check, Caddy "ask" endpoint, Pro plan only), app link files for the mobile app.

## 2026-12-12: v0.1 foundation and live queue

Done
- Project set up: NestJS 11, Drizzle, PostgreSQL 16, Redis (optional), Socket.IO, zod, Swagger at `/api/docs`.
- Data model: 14 phase 1 tables (`src/database/schema.ts`) and migrations.
- Row-level security on every tenant table with two database roles (`chamberline_app` bound by RLS, `chamberline_system` for narrow platform work). e2e test proves cross-tenant reads return nothing and cross-tenant inserts fail.
- Auth: phone OTP (6 digits, 5 min, 5 tries, 3 sends per 10 min), argon2id passwords, OTP login, password reset, 15-minute JWT + rotating refresh token (httpOnly cookie for web, body for mobile), reuse detection.
- Both sign-up paths: organization (centre) and individual doctor, with claiming by BMDC + phone, manual-review fallback, and invitations instead of duplicates.
- Organizations (practice and centre), chambers, doctor profiles, staff invitations, invitation accept/decline, doctor's one-view schedule across organizations.
- Weekly schedules; dated sessions generated on first read of a day; one-off sessions; daily cap.
- Serial queue: add (idempotent), call next, call out of turn, done, no-show (or move to end), restore, cancel, open/pause/close, delay notice with SMS to waiting patients. Live snapshots over Socket.IO with a version number.
- Public patient page (`/public/p/:token`, first name only, expires after the day) and waiting-room display (`/public/display/:code`, numbers only), cached 5 seconds.
- Audit log rows for every change. SMS through a console provider.
- Demo seed (`npm run db:seed`), Dockerfile, docker-compose for Postgres + Redis, GitHub Actions CI.
- Tests: unit (phone, time) and 10 e2e scenarios, all passing.

Web app
- The web client is in `chamberline-frontened` (Next.js 16), built against this API on 2026-12-12. It uses every endpoint above except billing.

Next
- BullMQ worker for SMS with two gateways, delivery-report webhook, monthly SMS quota per doctor.
- "Your turn soon" SMS when a patient is five places away.
- Platform admin endpoints to review claim requests (`claim_requests` with `pending`).
- Consent records before clinical data; patient merge.
- Billing module (plans, invoices, bKash/SSLCommerz).
- OpenAPI export for the Flutter client.
- Generate sessions ahead of time (a daily job for the next 14 days). Today they're created when an organization opens a date, so `GET /doctor/sessions` only shows dates a centre has already opened.
