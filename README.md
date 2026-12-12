# Chamberline API

Backend for Chamberline: live patient serials for doctors' chambers and diagnostic centres in Bangladesh, with e-prescriptions to follow.

See `claude.md` for the product context, rules and roadmap, and `progress.md` for what is done.

## Run it locally

Requirements: Node.js 22, PostgreSQL 16, Redis 7 (optional). With Docker: `docker compose up -d` starts both.

```bash
npm install
cp .env.example .env

# Without Docker, create the database and roles once (as a Postgres superuser):
sudo -u postgres bash scripts/setup-local-db.sh

npm run db:migrate
npm run db:seed        # demo centre; sign in with 01700000000 / chamberline
npm run start:dev      # http://localhost:4000/api/v1, docs at http://localhost:4000/api/docs
```

In development, OTP codes are returned in the API response (`devCode`) and SMS are printed to the log.

## Tests

```bash
sudo -u postgres DB_NAME=chamberline_test bash scripts/setup-local-db.sh   # once
npm test           # unit tests
npm run test:e2e   # end-to-end, against chamberline_test
```

## Main endpoints (prefix `/api/v1`)

| Area | Endpoints |
| --- | --- |
| Auth | `POST auth/otp`, `auth/signup/organization`, `auth/signup/doctor`, `auth/login`, `auth/login/otp`, `auth/password/reset`, `auth/refresh`, `auth/logout`, `GET me` |
| Organization | `POST organizations`, `GET/PATCH organization`, `chambers`, `doctors`, `staff` |
| Doctor self | `GET doctor/sessions`, `PATCH doctor/profile`, `POST doctor/claims/:id/confirm|decline`, `GET invitations`, `POST invitations/:id/accept|decline` |
| Scheduling | `schedules`, `GET sessions?date=`, `POST sessions`, `PATCH sessions/:id` |
| Queue | `GET sessions/:id/queue`, `POST sessions/:id/serials`, `sessions/:id/call-next`, `sessions/:id/status`, `sessions/:id/delay`, `serials/:id/call|complete|no-show|restore|cancel`, `GET patients?q=` |
| Public | `GET public/p/:token`, `GET public/display/:code` |

Organization-scoped calls need `Authorization: Bearer <token>` and `X-Org-Id: <organization id>`.

Real-time: connect Socket.IO to `/queue` with `auth: { token, orgId }`, emit `join` with `{ sessionId }`, listen for `queue.changed`.
