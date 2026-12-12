import 'reflect-metadata';
import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import * as argon2 from 'argon2';
import { eq } from 'drizzle-orm';
import { AppModule } from '../app.module';
import { MembershipResolver } from '../common/auth/membership.resolver';
import { todayInDhaka, weekdayOf } from '../common/time';
import { QueueService } from '../modules/queue/queue.service';
import { SchedulingService } from '../modules/scheduling/scheduling.service';
import { ChambersService } from '../modules/tenancy/chambers.service';
import { DoctorsService } from '../modules/tenancy/doctors.service';
import { OrganizationsService } from '../modules/tenancy/organizations.service';
import { DatabaseService } from './database.service';
import { users } from './schema';

/**
 * Demo data for local development: one centre, two chambers, two doctors, today's sessions
 * and a few patients in line. Sign in with 01700000000 / chamberline.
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
  const names = ['Rahim Uddin', 'Karima Begum', 'Shafiqul Islam', 'Ayesha Siddika', 'Mohammad Ali', 'Fatema Khatun', 'Jahid Hasan', 'Rokeya Akter'];
  for (const [i, name] of names.entries()) {
    await queue.addSerial(ctx, user.id, sessions[0].id, { patient: { name, phone: `+88017${String(10000000 + i * 1371).slice(0, 8)}`, ageYears: 20 + i * 6 }, source: i % 3 === 0 ? 'phone' : 'walk_in' });
  }
  await queue.callNext(ctx, user.id, sessions[0].id);
  await queue.callNext(ctx, user.id, sessions[0].id);

  console.log('Demo data ready. Sign in with 01700000000 / chamberline');
  await app.close();
}

seed().catch((err) => {
  console.error(err);
  process.exit(1);
});
