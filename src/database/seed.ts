import 'reflect-metadata';
import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import * as argon2 from 'argon2';
import { eq } from 'drizzle-orm';
import { AppModule } from '../app.module';
import { MembershipResolver } from '../common/auth/membership.resolver';
import { addDays, todayInDhaka, weekdayOf } from '../common/time';
import { PatientsService } from '../modules/patients/patients.service';
import { PrescriptionsService } from '../modules/prescriptions/prescriptions.service';
import { QueueService } from '../modules/queue/queue.service';
import { SchedulingService } from '../modules/scheduling/scheduling.service';
import { ChambersService } from '../modules/tenancy/chambers.service';
import { DoctorsService } from '../modules/tenancy/doctors.service';
import { OrganizationsService } from '../modules/tenancy/organizations.service';
import { DatabaseService } from './database.service';
import { doctors as doctorsTable, users } from './schema';

/**
 * Demo data for local development: one centre, two chambers, two doctors, today's sessions,
 * a few patients in line, bookings for the next days and one finalized prescription.
 * Sign in as the centre owner with 01700000000 / chamberline, or as Dr. Farhana Rahman
 * (who writes prescriptions) with 01811000002 / chamberline.
 */
async function seed() {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  const db = app.get(DatabaseService);
  const phone = '+8801700000000';
  const [existing] = await db.system.select().from(users).where(eq(users.phone, phone));
  if (existing) {
    console.log('Demo data already exists. Sign in with 01700000000 / chamberline');
    await app.close();
    return;
  }
  const [user] = await db.system
    .insert(users)
    .values({ phone, name: 'Nusrat Jahan', passwordHash: await argon2.hash('chamberline', { type: argon2.argon2id }), phoneVerifiedAt: new Date() })
    .returning();
  const org = await app.get(OrganizationsService).create(user.id, 'centre', { name: 'Green Life Diagnostic', area: 'Dhanmondi, Dhaka', address: 'House 32, Road 2' });
  const ctx = (await app.get(MembershipResolver).inOrg(user.id, org.id))!;

  const chambers = app.get(ChambersService);
  const c1 = await chambers.create(ctx, user.id, { name: 'Chamber 3', room: '2nd floor' });
  const c2 = await chambers.create(ctx, user.id, { name: 'Chamber 7', room: '3rd floor' });

  const doctors = app.get(DoctorsService);
  const d1 = await doctors.addToOrg(ctx, user.id, { name: 'Dr. Farhana Rahman', bmdcNumber: 'A45210', phone: '+8801811000002', specialty: 'Medicine', qualifications: 'MBBS, FCPS (Medicine)' });
  const d2 = await doctors.addToOrg(ctx, user.id, { name: 'Dr. Tanvir Ahmed', bmdcNumber: 'A51877', phone: '+8801911000003', specialty: 'Child health', qualifications: 'MBBS, DCH' });

  const today = todayInDhaka();
  const scheduling = app.get(SchedulingService);
  for (let wd = 0; wd < 7; wd++) {
    if (wd !== 5) await scheduling.createSchedule(ctx, user.id, { chamberId: c1.id, doctorId: d1.doctorId, weekday: wd, startTime: '17:00', endTime: '21:00', dailyCap: 40 });
  }
  await scheduling.createSchedule(ctx, user.id, { chamberId: c2.id, doctorId: d2.doctorId, weekday: weekdayOf(today), startTime: '18:30', endTime: '22:00', dailyCap: 30 });

  const sessions = await scheduling.listSessions(ctx, today);
  const queue = app.get(QueueService);
  const people: [string, 'female' | 'male'][] = [
    ['Rahim Uddin', 'male'],
    ['Karima Begum', 'female'],
    ['Shafiqul Islam', 'male'],
    ['Ayesha Siddika', 'female'],
    ['Mohammad Ali', 'male'],
    ['Fatema Khatun', 'female'],
    ['Jahid Hasan', 'male'],
    ['Rokeya Akter', 'female'],
  ];
  const farhanaToday = sessions.find((x) => x.doctorId === d1.doctorId)!;
  for (const [i, [name, sex]] of people.entries()) {
    await queue.addSerial(ctx, user.id, farhanaToday.id, {
      patient: { name, sex, phone: `+88017${String(10000000 + i * 1371).slice(0, 8)}`, ageYears: 20 + i * 6 },
      source: i % 3 === 0 ? 'phone' : 'walk_in',
      notify: false,
    });
  }
  await queue.callNext(ctx, user.id, farhanaToday.id);
  await queue.callNext(ctx, user.id, farhanaToday.id);

  // Phone bookings for the next sittings.
  const ahead = await scheduling.bookableSittings(ctx, { doctorId: d1.doctorId, from: addDays(today, 1), days: 4 });
  const bookings: [string, 'female' | 'male', number][] = [
    ['Nasima Akter', 'female', 31],
    ['Abdul Karim', 'male', 58],
    ['Shirin Akter', 'female', 27],
    ['Habibur Rahman', 'male', 9],
  ];
  for (const [i, [name, sex, age]] of bookings.entries()) {
    const target = ahead[i % Math.max(1, ahead.length)];
    if (target) await queue.addSerial(ctx, user.id, target.id, { patient: { name, sex, ageYears: age, phone: `+88018${String(20000000 + i * 4111).slice(0, 8)}` }, source: 'phone', notify: false });
  }

  // Dr. Farhana has an account and has claimed her profile, so she can write prescriptions.
  const [docUser] = await db.system
    .insert(users)
    .values({ phone: '+8801811000002', name: 'Farhana Rahman', passwordHash: await argon2.hash('chamberline', { type: argon2.argon2id }), phoneVerifiedAt: new Date() })
    .returning();
  await db.system.update(doctorsTable).set({ userId: docUser.id, claimedAt: new Date() }).where(eq(doctorsTable.id, d1.doctorId));
  const docCtx = (await app.get(MembershipResolver).inOrg(docUser.id, org.id))!;

  const rahim = (await app.get(PatientsService).lookup(ctx, 'Rahim'))[0];
  if (rahim && process.env.CLINICAL_DATA_KEY) {
    await app.get(PatientsService).recordConsent(ctx, user.id, rahim.id);
    const rx = app.get(PrescriptionsService);
    const draft = await rx.create(docCtx, docUser.id, { patientId: rahim.id });
    await rx.finalize(docCtx, docUser.id, draft.id, {
      complaints: 'Headache and dizziness for two weeks',
      history: 'Known hypertensive for 3 years, irregular medicine',
      examination: 'Alert, not pale',
      vitals: { bp: '160/100', pulse: 84, tempF: null, weightKg: 72, spo2: 98 },
      diagnosis: 'Essential hypertension, uncontrolled',
      medicines: [
        { form: 'tab', name: 'Amlodipine', strength: '5 mg', dose: '0+0+1', timing: 'after_meal', durationDays: null, continuing: true, note: '' },
        { form: 'tab', name: 'Losartan', strength: '50 mg', dose: '1+0+0', timing: 'after_meal', durationDays: null, continuing: true, note: '' },
        { form: 'tab', name: 'Napa', strength: '500 mg', dose: '1+0+1', timing: 'after_meal', durationDays: 3, continuing: false, note: 'Only for headache' },
      ],
      tests: ['Lipid profile', 'Serum creatinine', 'ECG'],
      advice: 'লবণ কম খাবেন। প্রতিদিন ৩০ মিনিট হাঁটবেন। নিয়মিত ওষুধ খাবেন।',
      followUp: { inDays: 14, note: 'Bring the test reports' },
    });
  }

  console.log('Demo data ready. Centre owner: 01700000000 / chamberline. Doctor: 01811000002 / chamberline');
  await app.close();
}

seed().catch((err) => {
  console.error(err);
  process.exit(1);
});
