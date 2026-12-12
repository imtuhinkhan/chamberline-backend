import { HttpException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { DatabaseService } from '../../database/database.service';
import { otpCodes } from '../../database/schema';
import { NotificationsService } from '../notifications/notifications.service';

type Purpose = 'signup' | 'login' | 'reset';

const TTL_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const MAX_PER_WINDOW = 3;
const WINDOW_MS = 10 * 60 * 1000;

/** Phone one-time codes: 6 digits, 5 minutes, 5 tries, 3 sends per 10 minutes per phone. Stored hashed. */
@Injectable()
export class OtpService {
  constructor(
    private readonly db: DatabaseService,
    private readonly config: ConfigService,
    private readonly notifications: NotificationsService,
  ) {}

  private hash(phone: string, code: string) {
    return createHmac('sha256', this.config.getOrThrow<string>('OTP_SECRET')).update(`${phone}:${code}`).digest('hex');
  }

  async request(phone: string, purpose: Purpose): Promise<{ devCode?: string }> {
    const since = new Date(Date.now() - WINDOW_MS);
    const [{ count }] = await this.db.system
      .select({ count: sql<number>`count(*)::int` })
      .from(otpCodes)
      .where(and(eq(otpCodes.phone, phone), gt(otpCodes.createdAt, since)));
    if (count >= MAX_PER_WINDOW) {
      throw new HttpException('Too many codes sent to this number. Try again in 10 minutes.', HttpStatus.TOO_MANY_REQUESTS);
    }

    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await this.db.system.insert(otpCodes).values({
      phone,
      purpose,
      codeHash: this.hash(phone, code),
      expiresAt: new Date(Date.now() + TTL_MS),
    });
    await this.notifications.sendNow(phone, `Your Chamberline code is ${code}. It expires in 5 minutes. Do not share it.`);

    const echo = this.config.get('OTP_DEV_ECHO') === 'true' && this.config.get('NODE_ENV') !== 'production';
    return echo ? { devCode: code } : {};
  }

  /** Consumes the latest live code for this phone and purpose, or throws. */
  async verify(phone: string, purpose: Purpose, code: string): Promise<void> {
    const [row] = await this.db.system
      .select()
      .from(otpCodes)
      .where(and(eq(otpCodes.phone, phone), eq(otpCodes.purpose, purpose), isNull(otpCodes.consumedAt), gt(otpCodes.expiresAt, new Date())))
      .orderBy(desc(otpCodes.createdAt))
      .limit(1);
    if (!row || row.attempts >= MAX_ATTEMPTS) throw new UnauthorizedException('The code has expired. Ask for a new one.');

    const expected = Buffer.from(row.codeHash, 'hex');
    const given = Buffer.from(this.hash(phone, code), 'hex');
    if (!timingSafeEqual(expected, given)) {
      await this.db.system.update(otpCodes).set({ attempts: row.attempts + 1 }).where(eq(otpCodes.id, row.id));
      throw new UnauthorizedException('That code is not right. Check the SMS and try again.');
    }
    await this.db.system.update(otpCodes).set({ consumedAt: new Date() }).where(eq(otpCodes.id, row.id));
  }
}
