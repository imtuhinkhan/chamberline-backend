# Chamberline backend: context and plan

This file is the working brief for anyone (human or Claude) building this repo. Read it before changing code, and update `progress.md` after every finished task.

## What Chamberline is

A product of Onesoftauto (Dhaka) for doctors' evening chambers and diagnostic centres in Bangladesh:

- **Phase 1:** a live patient serial queue. The assistant adds patients and calls the next number; patients follow their position on a phone page from an SMS link; waiting rooms show a screen.
- **Phase 2:** consultations and e-prescriptions with Bangla PDFs.

Design source of truth: the "Chamberline software architecture" doc (Claude Doc, December 2026). This repo is the API. The web app lives in `chamberline-frontened`; the Flutter app comes later.

## Two front doors

1. **Organization path.** A centre admin signs up with phone OTP and the centre's details. They add chambers, create doctor profiles (name, BMDC number, phone, specialty) and set schedules. Profiles start *unclaimed*; the queue works before the doctor ever logs in.
2. **Individual doctor path.** A doctor signs up with phone OTP and BMDC number, then opens their own *practice* (an organization of type `practice`) with chambers and schedules.

Linking rules (implemented in `src/modules/tenancy/doctors.service.ts`):

| Case | Result |
| --- | --- |
| BMDC and phone match an unclaimed profile | `claim_available`: the doctor confirms "Is this you?", one account, both schedules |
| BMDC matches, phone differs | `pending_review`: a Chamberline admin checks the certificate |
| BMDC already claimed by another account | `pending_review` |
| A centre adds a BMDC that already exists | an invitation (membership `invited`), never a duplicate |
| Doctor leaves a centre | membership `ended`; the centre keeps its patient records |

## Stack

- Node.js 22, TypeScript, **NestJS 11** (Nest 12 is ESM-only and broke Jest; revisit later).
- **PostgreSQL 16** with **Drizzle ORM**; SQL migrations in `src/database/migrations`.
- **Redis** for the Socket.IO adapter (multi-process fan-out) and the 5-second public page cache. Optional in development.
- **Socket.IO** namespace `/queue` for staff screens; patients poll `GET /public/p/:token`.
- **zod** for request validation (`ZodPipe`), argon2id for passwords, JWT access tokens (15 min) + rotating refresh tokens.

## Rules this codebase keeps

- **Tenant isolation is enforced by the database.** Tenant tables (`chambers, memberships, schedules, sessions, patients, serials, consents, prescriptions, audit_log`) have row-level security. Everyday code runs through `db.tenant(orgId, fn)`, which uses the `chamberline_app` role and sets `app.org_id` for the transaction. A forgotten WHERE returns nothing, not another centre's patients.
- **`db.system` bypasses RLS.** Use it only for sign-up, claiming, invitations, the doctor's own cross-organization schedule, the public pages, global directory writes (`organizations`, `doctors`) and the doctor's own medicine shortlist (`doctor_medicines`, always filtered to the caller's doctor id). Every new use needs a comment saying why.
- **The server owns the serial queue.** Every queue command locks the session row (`SELECT ... FOR UPDATE`), changes it in one transaction, bumps `queue_version` and then broadcasts the full snapshot. Clients never compute numbers.
- **Writes that create serials accept `Idempotency-Key`.** Retries from shaky connections must never create a second serial.
- **Audit every change** with `AuditService.record(tx, ...)` inside the same transaction. Never put clinical text in audit `meta`, logs or SMS.
- **Clinical content is encrypted in the API.** Prescription content is AES-256-GCM encrypted (`src/common/crypto.ts`, key `CLINICAL_DATA_KEY`, row id as associated data) before it reaches Postgres. Never log it, never put it in audit `meta`, never search it in SQL.
- **Prescriptions:** only a doctor writes, and only their own. Drafts are visible to their author alone; finalized ones are locked and the organization's desk can read and print them. Changing a finalized prescription means an amendment (a new version with `supersedes_id`); finalizing it marks the old one `superseded`. Nothing is deleted: drafts are `discarded`. Drafts autosave against the lenient `draftContentSchema` (half-typed medicines, "120/"); finalize re-checks the strict `prescriptionContentSchema` and answers 400 with `fields`.
- **Consent before clinical data.** A prescription needs an active consent row for the patient (method `assistant_tick`, notice version `CONSENT_NOTICE_VERSION`). The API answers 409 with `code: consent_required` otherwise.
- **An appointment is a serial booked ahead.** Booking uses the same `POST /sessions/:id/serials` (with `source: phone`) into a future sitting from `GET /sittings/bookable`; it joins that day's live queue. Walk-ins are `arrived` when made; bookings are checked in (`POST /serials/:id/arrive`). Moving a booking (`POST /serials/:id/move`) cancels the old serial and gives a new number. Sittings on earlier days take no new serials.
- **SMS never carries a diagnosis or medicine**, only a link with a 128-bit token. Patient links die after the session day.
- **Dates are Bangladesh dates** (`todayInDhaka()`), never UTC dates.
- **Phones are stored as E.164** (`+8801XXXXXXXXX`) via `zPhone`.
- Error messages are plain sentences a desk assistant can act on.

## Layout

```
src/
  common/            auth guard, decorators, zod helpers, phone/time utils
  database/          schema.ts, migrations, migrate.ts, seed.ts, DatabaseService
  modules/
    identity/        OTP, sign-up (both paths), login, refresh, /me
    tenancy/         organizations, chambers, doctors + claiming, staff, invitations
    scheduling/      weekly schedules, dated sessions
    queue/           serial commands (add, call, recall, arrive, move...), snapshot, Socket.IO gateway
    patients/        patient list, look-up, profile and history, edit, CSV export, consent, appointments list
    prescriptions/   encrypted e-prescriptions: drafts, finalize, amend, the doctor's medicine shortlist
    public/          patient live page, waiting-room display
    notifications/   SmsProvider interface (console for now)
    audit/, cache/, health/
test/app.e2e-spec.ts end-to-end tests incl. cross-tenant checks
```

## Roles

`owner`, `centre_admin`, `doctor`, `assistant`, `front_desk`. Routes declare `@InOrg(...roles)`; the client sends `X-Org-Id`. A user whose only role in an organization is `doctor` sees only their own sessions there.

## Roadmap (from the architecture doc)

1. Foundations: auth, sign-up and claiming, organizations, chambers, schedules. **Done in v0.1.**
2. Serial queue with live updates and the patient page. **Done in v0.1.**
3. SMS worker (BullMQ), two Bangladeshi gateways, delivery reports, per-doctor monthly quota.
4. Consent capture before clinical data (**assistant tick done, December 2026**); patient merge.
5. Billing: plans, invoices, bKash and SSLCommerz callbacks, SMS packs.
6. Platform admin: claim reviews, onboarding, support view.
7. Phase 2: visits, prescriptions (encrypted at rest, locked versions) (**done, December 2026**: prescriptions tied to serials, which are the visits), Bangla PDFs via Gotenberg (the web app prints a Bangla-labelled page for now), medicine catalog (for now each doctor's own shortlist, learned from their prescriptions).

Open choices still with Tuhin: hosting in Dhaka vs Singapore (legal check), NestJS vs Laravel (this repo assumes NestJS), consent capture method (built: the desk ticks it; an SMS link is the alternative), medicine catalog source, whether desk staff should read finalized prescriptions (built: yes, to print them).

## Running tests locally

e2e tests need Postgres with the three roles. Any local Postgres works: `DB_NAME=chamberline_test bash scripts/setup-local-db.sh` as a superuser, then `TEST_DB_HOST=localhost:5432 npm run test:e2e`. `.env` points at the shared Supabase dev database; new migrations must be applied there with `npm run db:migrate`.
