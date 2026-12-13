# Progress

Newest first. Update after every finished task.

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
