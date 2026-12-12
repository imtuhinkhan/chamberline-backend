import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import { io, Socket } from 'socket.io-client';
import { AppModule } from '../src/app.module';
import { todayInDhaka, weekdayOf } from '../src/common/time';
import { runMigrations } from '../src/database/migrate';
import { setupApp } from '../src/setup-app';

/**
 * End-to-end: both sign-up paths, claiming, chambers, schedules, the live serial queue,
 * the public patient page, and the tenant-isolation guarantee (one centre never sees another's data).
 */
describe('Chamberline API (e2e)', () => {
  let app: INestApplication;
  let api: ReturnType<typeof request>;
  const today = todayInDhaka();

  beforeAll(async () => {
    await runMigrations();
    const owner = new Pool({ connectionString: process.env.DATABASE_URL_OWNER });
    await owner.query(
      `TRUNCATE audit_log, consents, serials, patients, sessions, schedules, memberships, chambers, claim_requests, doctors, organizations, auth_sessions, otp_codes, users CASCADE`,
    );
    await owner.end();

    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = setupApp(mod.createNestApplication());
    await app.listen(0);
    api = request(app.getHttpServer());
  });

  afterAll(async () => {
    await app?.close();
  });

  async function otp(phone: string, purpose = 'signup') {
    const res = await api.post('/api/v1/auth/otp').send({ phone, purpose }).expect(200);
    return res.body.devCode as string;
  }

  async function signupCentre(phone: string, name: string) {
    const code = await otp(phone);
    const res = await api
      .post('/api/v1/auth/signup/organization')
      .send({ phone, code, name: 'Admin ' + name, password: 'password123', organization: { name, area: 'Dhanmondi' } })
      .expect(201);
    return { token: res.body.accessToken as string, orgId: res.body.orgId as string, cookie: res.headers['set-cookie'] };
  }

  const as = (token: string, orgId?: string) => ({
    get: (url: string) => api.get(`/api/v1${url}`).set('Authorization', `Bearer ${token}`).set(orgId ? { 'X-Org-Id': orgId } : {}),
    post: (url: string, body?: object) =>
      api
        .post(`/api/v1${url}`)
        .set('Authorization', `Bearer ${token}`)
        .set(orgId ? { 'X-Org-Id': orgId } : {})
        .send(body ?? {}),
  });

  let centreA: { token: string; orgId: string; cookie: unknown };
  let centreB: { token: string; orgId: string };
  let chamberId: string;
  let doctorId: string;
  let sessionId: string;

  it('signs up a centre and refreshes the session cookie', async () => {
    centreA = await signupCentre('01711000001', 'Popular Diagnostic Dhanmondi');
    expect(centreA.orgId).toBeDefined();
    const me = await as(centreA.token).get('/me').expect(200);
    expect(me.body.organizations[0].roles).toContain('owner');

    const refreshed = await api.post('/api/v1/auth/refresh').set('Cookie', centreA.cookie as string[]).expect(200);
    expect(refreshed.body.accessToken).toBeDefined();
    // The old refresh token is now spent; replaying it revokes the session.
    await api.post('/api/v1/auth/refresh').set('Cookie', centreA.cookie as string[]).expect(401);
  });

  it('rejects a wrong OTP and a duplicate phone', async () => {
    await otp('01711000009');
    await api
      .post('/api/v1/auth/signup/organization')
      .send({ phone: '01711000009', code: '000000', name: 'X Y', password: 'password123', organization: { name: 'Nope' } })
      .expect((r) => expect([401]).toContain(r.status));
    await api
      .post('/api/v1/auth/signup/organization')
      .send({ phone: '01711000001', code: '123456', name: 'X Y', password: 'password123', organization: { name: 'Again' } })
      .expect(409);
  });

  it('adds a chamber and an unclaimed doctor profile', async () => {
    const a = as(centreA.token, centreA.orgId);
    const chamber = await a.post('/chambers', { name: 'Room 4', room: '4th floor' }).expect(201);
    chamberId = chamber.body.id;
    const doc = await a.post('/doctors', { name: 'Dr. Farhana Rahman', bmdcNumber: 'A-45210', phone: '01811000002', specialty: 'Medicine' }).expect(201);
    expect(doc.body.outcome).toBe('created');
    doctorId = doc.body.doctorId;
    const list = await a.get('/doctors').expect(200);
    expect(list.body).toHaveLength(1);
    expect(list.body[0].claimed).toBe(false);
  });

  it('schedules the doctor and generates today’s session', async () => {
    const a = as(centreA.token, centreA.orgId);
    await a.post('/schedules', { chamberId, doctorId, weekday: weekdayOf(today), startTime: '17:00', endTime: '21:00', dailyCap: 3 }).expect(201);
    const sessions = await a.get(`/sessions?date=${today}`).expect(200);
    expect(sessions.body).toHaveLength(1);
    sessionId = sessions.body[0].id;
    // Reading again does not create a duplicate.
    expect((await a.get(`/sessions?date=${today}`)).body).toHaveLength(1);
  });

  it('runs the serial queue with live updates', async () => {
    const a = as(centreA.token, centreA.orgId);
    const socket: Socket = io(`http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}/queue`, {
      auth: { token: centreA.token, orgId: centreA.orgId },
      transports: ['websocket'],
    });
    const joined = await new Promise<{ ok: boolean }>((resolve) => socket.on('connect', () => socket.emit('join', { sessionId }, resolve)));
    expect(joined.ok).toBe(true);
    const versions: number[] = [];
    socket.on('queue.changed', (snap: { session: { version: number } }) => versions.push(snap.session.version));

    const first = await a.post(`/sessions/${sessionId}/serials`, { patient: { name: 'Rahim Uddin', phone: '01911000003', ageYears: 54 } }).set('Idempotency-Key', 'add-rahim-0001').expect(201);
    expect(first.body.serial.number).toBe(1);
    // Same key again: no second serial.
    const replay = await a.post(`/sessions/${sessionId}/serials`, { patient: { name: 'Rahim Uddin', phone: '01911000003' } }).set('Idempotency-Key', 'add-rahim-0001').expect(201);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.serial.number).toBe(1);

    await a.post(`/sessions/${sessionId}/serials`, { patient: { name: 'Karima Begum' } }).expect(201);
    await a.post(`/sessions/${sessionId}/serials`, { patient: { name: 'Shafiq Islam', phone: '01611000004' } }).expect(201);
    // Cap is 3.
    await a.post(`/sessions/${sessionId}/serials`, { patient: { name: 'Over Cap' } }).expect(409);

    const called = await a.post(`/sessions/${sessionId}/call-next`).expect(200);
    expect(called.body.result.called).toBe(1);
    expect(called.body.snapshot.nowServing.number).toBe(1);

    // Karima (2) is not here: move to the end.
    const karima = called.body.snapshot.serials.find((s: { number: number }) => s.number === 2);
    await a.post(`/serials/${karima.id}/no-show`, { moveToEnd: true }).expect(200);

    const next = await a.post(`/sessions/${sessionId}/call-next`).expect(200);
    expect(next.body.result.called).toBe(3); // Shafiq, since Karima went to the back
    const snap = next.body.snapshot;
    expect(snap.serials.find((s: { number: number }) => s.number === 1).status).toBe('done');
    expect(snap.counts.waiting).toBe(1);

    await new Promise((r) => setTimeout(r, 200));
    socket.close();
    expect(versions.length).toBeGreaterThanOrEqual(5);
    expect([...versions].sort((x, y) => x - y)).toEqual(versions);

    // Public patient page for Karima: first name only, one ahead of nobody, now serving 3.
    const token = snap.serials.find((s: { number: number }) => s.number === 2).publicToken;
    const pub = await api.get(`/api/v1/public/p/${token}`).expect(200);
    expect(pub.body.me).toMatchObject({ firstName: 'Karima', number: 2, status: 'waiting', ahead: 0 });
    expect(pub.body.nowServing).toBe(3);
    expect(JSON.stringify(pub.body)).not.toContain('Begum');

    const display = await api.get(`/api/v1/public/display/${snap.session.displayCode}`).expect(200);
    expect(display.body.upcoming).toEqual([2]);
  });

  it('keeps every centre’s data separate', async () => {
    const signed = await signupCentre('01711000005', 'Ibn Sina Mirpur');
    centreB = signed;
    const b = as(centreB.token, centreB.orgId);
    expect((await b.get('/chambers').expect(200)).body).toHaveLength(0);
    expect((await b.get('/doctors').expect(200)).body).toHaveLength(0);
    await b.get(`/sessions/${sessionId}/queue`).expect(404);

    // Centre B cannot act inside centre A by sending A's id.
    await as(centreB.token, centreA.orgId).get('/chambers').expect(403);
  });

  it('turns a second centre’s add into an invitation, not a duplicate', async () => {
    const b = as(centreB.token, centreB.orgId);
    const res = await b.post('/doctors', { name: 'Farhana Rahman', bmdcNumber: 'a-45210', phone: '01811000002' }).expect(201);
    expect(res.body.outcome).toBe('invited');
    expect(res.body.doctorId).toBe(doctorId);
  });

  it('lets the doctor sign up, confirm the centre-made profile and see both schedules', async () => {
    const code = await otp('01811000002');
    const res = await api
      .post('/api/v1/auth/signup/doctor')
      .send({ phone: '01811000002', code, name: 'Farhana Rahman', password: 'password123', bmdcNumber: 'A45210' })
      .expect(201);
    expect(res.body.doctor.status).toBe('claim_available');
    expect(res.body.doctor.addedBy).toBe('Popular Diagnostic Dhanmondi');
    const token = res.body.accessToken as string;

    await as(token).post(`/doctor/claims/${res.body.doctor.claimId}/confirm`).expect(201);
    const me = await as(token).get('/me').expect(200);
    expect(me.body.doctor.id).toBe(doctorId);
    expect(me.body.organizations.map((o: { id: string }) => o.id)).toContain(centreA.orgId);
    expect(me.body.invitations).toHaveLength(1); // centre B's invitation

    await as(token).post(`/invitations/${me.body.invitations[0].id}/accept`).expect(201);
    const sessions = await as(token).get(`/doctor/sessions?from=${today}&to=${today}`).expect(200);
    expect(sessions.body).toHaveLength(1);
    expect(sessions.body[0].booked).toBe(3);

    // Her own practice, with herself as its doctor.
    const practice = await as(token).post('/organizations', { type: 'practice', name: 'Dr. Farhana’s Chamber' }).expect(201);
    const after = await as(token).get('/me').expect(200);
    const mine = after.body.organizations.find((o: { id: string }) => o.id === practice.body.id);
    expect(mine.roles.sort()).toEqual(['doctor', 'owner']);
  });

  it('sends a phone mismatch to manual review', async () => {
    await as(centreA.token, centreA.orgId).post('/doctors', { name: 'Dr. Kamal Hossain', bmdcNumber: '77881', phone: '01511000006' }).expect(201);
    const code = await otp('01511000007');
    const res = await api
      .post('/api/v1/auth/signup/doctor')
      .send({ phone: '01511000007', code, name: 'Kamal Hossain', password: 'password123', bmdcNumber: '77881' })
      .expect(201);
    expect(res.body.doctor).toMatchObject({ status: 'pending_review', reason: 'phone_mismatch' });
  });

  it('stops the app role from reading across tenants even without a WHERE clause', async () => {
    const app = new Pool({ connectionString: process.env.DATABASE_URL_APP });
    const client = await app.connect();
    try {
      await client.query('BEGIN');
      await client.query(`select set_config('app.org_id', $1, true)`, [centreB.orgId]);
      const { rows } = await client.query('select * from serials');
      expect(rows).toHaveLength(0);
      await client.query('ROLLBACK');
      // No org set at all: nothing.
      const none = await client.query('select * from chambers');
      expect(none.rows).toHaveLength(0);
      await expect(client.query(`insert into chambers (org_id, name) values ($1, 'sneaky')`, [centreA.orgId])).rejects.toThrow(/row-level security/);
    } finally {
      client.release();
      await app.end();
    }
  });
});
