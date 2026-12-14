/**
 * Chamberline phase 1 data model.
 *
 * Global tables (no org_id): users, otp_codes, auth_sessions, organizations, doctors, claim_requests.
 * Tenant tables (org_id + row-level security): chambers, memberships, schedules, sessions,
 * patients, serials, consents, prescriptions, audit_log. RLS policies live in the custom SQL
 * migrations (0001_roles_and_rls.sql, 0003_clinical_rls.sql), not here.
 * Global per-doctor table: doctor_medicines (the doctor's own medicine shortlist, no patient data).
 */
import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  text,
  time,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const id = () => uuid('id').primaryKey().default(sql`gen_random_uuid()`);
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const orgType = pgEnum('org_type', ['practice', 'centre']);
export const memberRole = pgEnum('member_role', ['owner', 'centre_admin', 'doctor', 'assistant', 'front_desk']);
export const memberStatus = pgEnum('member_status', ['invited', 'active', 'ended']);
export const otpPurpose = pgEnum('otp_purpose', ['signup', 'login', 'reset']);
export const claimStatus = pgEnum('claim_status', ['pending', 'approved', 'rejected']);
export const sessionStatus = pgEnum('session_status', ['scheduled', 'open', 'paused', 'closed', 'cancelled']);
export const serialStatus = pgEnum('serial_status', ['waiting', 'called', 'done', 'no_show', 'cancelled']);
export const serialSource = pgEnum('serial_source', ['walk_in', 'phone', 'online']);
export const sex = pgEnum('sex', ['female', 'male', 'other']);
export const prescriptionStatus = pgEnum('prescription_status', ['draft', 'final', 'superseded', 'discarded']);

// ---------- Identity ----------

export const users = pgTable('users', {
  id: id(),
  phone: text('phone').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash'),
  phoneVerifiedAt: timestamp('phone_verified_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const otpCodes = pgTable(
  'otp_codes',
  {
    id: id(),
    phone: text('phone').notNull(),
    purpose: otpPurpose('purpose').notNull(),
    codeHash: text('code_hash').notNull(),
    attempts: integer('attempts').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index('otp_codes_phone_idx').on(t.phone, t.purpose, t.createdAt)],
);

export const authSessions = pgTable(
  'auth_sessions',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    refreshHash: text('refresh_hash').notNull(),
    userAgent: text('user_agent'),
    ip: text('ip'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [index('auth_sessions_user_idx').on(t.userId)],
);

// ---------- Tenancy ----------

export const organizations = pgTable('organizations', {
  id: id(),
  type: orgType('type').notNull(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  address: text('address'),
  area: text('area'),
  phone: text('phone'),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: createdAt(),
});

/** A doctor is a person with a BMDC number. Profiles a centre creates stay unclaimed (user_id null) until claimed. */
export const doctors = pgTable('doctors', {
  id: id(),
  bmdcNumber: text('bmdc_number').notNull().unique(),
  name: text('name').notNull(),
  phone: text('phone').notNull(),
  specialty: text('specialty'),
  qualifications: text('qualifications'),
  userId: uuid('user_id').unique().references(() => users.id),
  createdByOrgId: uuid('created_by_org_id').references(() => organizations.id),
  claimedAt: timestamp('claimed_at', { withTimezone: true }),
  createdAt: createdAt(),
});

/** BMDC matched but the phone did not: a Chamberline admin checks the certificate before linking. */
export const claimRequests = pgTable('claim_requests', {
  id: id(),
  doctorId: uuid('doctor_id').notNull().references(() => doctors.id),
  userId: uuid('user_id').notNull().references(() => users.id),
  reason: text('reason').notNull(),
  certificateUrl: text('certificate_url'),
  status: claimStatus('status').notNull().default('pending'),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  createdAt: createdAt(),
});

export const chambers = pgTable(
  'chambers',
  {
    id: id(),
    orgId: uuid('org_id').notNull().references(() => organizations.id),
    name: text('name').notNull(),
    address: text('address'),
    area: text('area'),
    room: text('room'),
    phone: text('phone'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index('chambers_org_idx').on(t.orgId)],
);

/**
 * Links a user (staff) or a doctor profile to an organization with a role.
 * Staff invited before they have an account carry invited_phone until they sign up.
 */
export const memberships = pgTable(
  'memberships',
  {
    id: id(),
    orgId: uuid('org_id').notNull().references(() => organizations.id),
    userId: uuid('user_id').references(() => users.id),
    doctorId: uuid('doctor_id').references(() => doctors.id),
    invitedPhone: text('invited_phone'),
    invitedName: text('invited_name'),
    role: memberRole('role').notNull(),
    status: memberStatus('status').notNull().default('active'),
    invitedBy: uuid('invited_by').references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    index('memberships_org_idx').on(t.orgId),
    index('memberships_user_idx').on(t.userId),
    index('memberships_doctor_idx').on(t.doctorId),
    index('memberships_phone_idx').on(t.invitedPhone),
    check('memberships_subject_chk', sql`${t.userId} IS NOT NULL OR ${t.doctorId} IS NOT NULL OR ${t.invitedPhone} IS NOT NULL`),
  ],
);

// ---------- Scheduling ----------

/** A weekly rule: this doctor sits in this chamber on this weekday. Sessions are generated from it. */
export const schedules = pgTable(
  'schedules',
  {
    id: id(),
    orgId: uuid('org_id').notNull().references(() => organizations.id),
    chamberId: uuid('chamber_id').notNull().references(() => chambers.id),
    doctorId: uuid('doctor_id').notNull().references(() => doctors.id),
    weekday: smallint('weekday').notNull(), // 0 = Sunday ... 6 = Saturday
    startTime: time('start_time').notNull(),
    endTime: time('end_time'),
    dailyCap: integer('daily_cap').notNull().default(40),
    bookingOpen: boolean('booking_open').notNull().default(true),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index('schedules_org_idx').on(t.orgId),
    check('schedules_weekday_chk', sql`${t.weekday} BETWEEN 0 AND 6`),
    check('schedules_cap_chk', sql`${t.dailyCap} > 0`),
  ],
);

/** One sitting of a doctor in a chamber on a date. The serial queue hangs off this. */
export const sessions = pgTable(
  'sessions',
  {
    id: id(),
    orgId: uuid('org_id').notNull().references(() => organizations.id),
    chamberId: uuid('chamber_id').notNull().references(() => chambers.id),
    doctorId: uuid('doctor_id').notNull().references(() => doctors.id),
    scheduleId: uuid('schedule_id').references(() => schedules.id),
    date: date('date').notNull(),
    startTime: time('start_time').notNull(),
    endTime: time('end_time'),
    cap: integer('cap').notNull(),
    status: sessionStatus('status').notNull().default('scheduled'),
    queueVersion: integer('queue_version').notNull().default(0),
    nowServingSerialId: uuid('now_serving_serial_id'),
    lastNumber: integer('last_number').notNull().default(0),
    delayMinutes: integer('delay_minutes').notNull().default(0),
    delayNote: text('delay_note'),
    displayCode: text('display_code').notNull().unique(),
    /** Last time the desk called or recalled a patient; the waiting-room screen flashes on change. */
    lastCallAt: timestamp('last_call_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index('sessions_org_date_idx').on(t.orgId, t.date),
    index('sessions_doctor_date_idx').on(t.doctorId, t.date),
    uniqueIndex('sessions_schedule_date_uq').on(t.scheduleId, t.date),
  ],
);

// ---------- Patients and queue ----------

export const patients = pgTable(
  'patients',
  {
    id: id(),
    orgId: uuid('org_id').notNull().references(() => organizations.id),
    name: text('name').notNull(),
    phone: text('phone'),
    ageYears: smallint('age_years'),
    sex: sex('sex'),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('patients_org_phone_idx').on(t.orgId, t.phone), index('patients_org_name_idx').on(t.orgId, t.name)],
);

export const serials = pgTable(
  'serials',
  {
    id: id(),
    orgId: uuid('org_id').notNull().references(() => organizations.id),
    sessionId: uuid('session_id').notNull().references(() => sessions.id),
    patientId: uuid('patient_id').notNull().references(() => patients.id),
    number: integer('number').notNull(),
    position: integer('position').notNull(), // order in line; no-show moved to end gets a larger position
    status: serialStatus('status').notNull().default('waiting'),
    source: serialSource('source').notNull().default('walk_in'),
    publicToken: text('public_token').notNull().unique(),
    idempotencyKey: text('idempotency_key'),
    /** When the patient was at the centre. Walk-ins arrive when the serial is made; bookings when the desk checks them in. */
    arrivedAt: timestamp('arrived_at', { withTimezone: true }),
    calledAt: timestamp('called_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('serials_session_number_uq').on(t.sessionId, t.number),
    uniqueIndex('serials_org_idem_uq').on(t.orgId, t.idempotencyKey),
    index('serials_session_idx').on(t.sessionId, t.position),
    index('serials_patient_idx').on(t.patientId),
  ],
);

export const consents = pgTable('consents', {
  id: id(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  patientId: uuid('patient_id').notNull().references(() => patients.id),
  noticeVersion: text('notice_version').notNull(),
  method: text('method').notNull(), // 'assistant_tick' | 'sms_link'
  recordedBy: uuid('recorded_by').references(() => users.id),
  givenAt: timestamp('given_at', { withTimezone: true }).notNull().defaultNow(),
  withdrawnAt: timestamp('withdrawn_at', { withTimezone: true }),
});

// ---------- Prescriptions (phase 2) ----------

/**
 * A prescription is written by one doctor for one patient, usually during a serial.
 * The clinical content is encrypted in the API (AES-256-GCM, see common/crypto.ts) before it
 * reaches the database, so a database dump or backup holds no readable diagnosis or medicine.
 * A finalized prescription is locked: changing it means an amendment, a new version that
 * points at the one it replaces (supersedes_id), which then becomes 'superseded'.
 */
export const prescriptions = pgTable(
  'prescriptions',
  {
    id: id(),
    orgId: uuid('org_id').notNull().references(() => organizations.id),
    patientId: uuid('patient_id').notNull().references(() => patients.id),
    doctorId: uuid('doctor_id').notNull().references(() => doctors.id),
    serialId: uuid('serial_id').references(() => serials.id),
    version: integer('version').notNull().default(1),
    supersedesId: uuid('supersedes_id'),
    status: prescriptionStatus('status').notNull().default('draft'),
    contentEnc: text('content_enc').notNull(),
    keyVersion: smallint('key_version').notNull().default(1),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    finalizedAt: timestamp('finalized_at', { withTimezone: true }),
  },
  (t) => [
    index('prescriptions_patient_idx').on(t.orgId, t.patientId, t.createdAt),
    index('prescriptions_serial_idx').on(t.serialId),
    uniqueIndex('prescriptions_supersedes_uq').on(t.supersedesId),
  ],
);

/** A doctor's own medicine shortlist, learned from their finalized prescriptions. Follows the doctor across organizations. */
export const doctorMedicines = pgTable(
  'doctor_medicines',
  {
    id: id(),
    doctorId: uuid('doctor_id').notNull().references(() => doctors.id),
    form: text('form'),
    name: text('name').notNull(),
    strength: text('strength').notNull().default(''), // '' not null, so the unique index catches repeats
    dose: text('dose'),
    timing: text('timing'),
    durationDays: integer('duration_days'),
    useCount: integer('use_count').notNull().default(1),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('doctor_medicines_uq').on(t.doctorId, t.name, t.strength)],
);

/** Append-only. The app role can insert and read its own org's rows, never update or delete. */
export const auditLog = pgTable(
  'audit_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orgId: uuid('org_id').notNull().references(() => organizations.id),
    actorUserId: uuid('actor_user_id'),
    action: text('action').notNull(),
    entity: text('entity').notNull(),
    entityId: text('entity_id'),
    ip: text('ip'),
    userAgent: text('user_agent'),
    meta: jsonb('meta'),
    createdAt: createdAt(),
  },
  (t) => [index('audit_log_org_idx').on(t.orgId, t.createdAt)],
);
