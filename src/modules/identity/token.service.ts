import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { and, eq, isNull } from 'drizzle-orm';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { requestMeta } from '../../common/request-context';
import { DatabaseService } from '../../database/database.service';
import { authSessions } from '../../database/schema';

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  refreshExpiresAt: Date;
}

const sha256 = (v: string) => createHash('sha256').update(v).digest();

/**
 * Short-lived access JWT (15 minutes) plus a rotating refresh token tied to a device session.
 * Refresh token format: "<sessionId>.<secret>". Presenting an old secret revokes the session,
 * which cuts off a stolen token as soon as either party uses it.
 */
@Injectable()
export class TokenService {
  constructor(
    private readonly db: DatabaseService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  private get refreshDays() {
    return Number(this.config.get('REFRESH_TOKEN_TTL_DAYS') ?? 30);
  }

  private async access(userId: string, sessionId: string) {
    return this.jwt.signAsync(
      { sub: userId, sid: sessionId },
      { secret: this.config.getOrThrow('JWT_ACCESS_SECRET'), expiresIn: this.config.get('ACCESS_TOKEN_TTL') ?? '15m' },
    );
  }

  async issue(userId: string): Promise<TokenPair> {
    const secret = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + this.refreshDays * 86_400_000);
    const { ip, userAgent } = requestMeta();
    const [session] = await this.db.system
      .insert(authSessions)
      .values({ userId, refreshHash: sha256(secret).toString('hex'), expiresAt, ip, userAgent })
      .returning({ id: authSessions.id });
    return { accessToken: await this.access(userId, session.id), refreshToken: `${session.id}.${secret}`, refreshExpiresAt: expiresAt };
  }

  async rotate(refreshToken: string): Promise<TokenPair & { userId: string }> {
    const [sessionId, secret] = refreshToken.split('.');
    if (!sessionId || !secret || !/^[0-9a-f-]{36}$/.test(sessionId)) throw new UnauthorizedException('Sign in again');
    const [session] = await this.db.system
      .select()
      .from(authSessions)
      .where(and(eq(authSessions.id, sessionId), isNull(authSessions.revokedAt)));
    if (!session || session.expiresAt < new Date()) throw new UnauthorizedException('Sign in again');

    const ok = timingSafeEqual(Buffer.from(session.refreshHash, 'hex'), sha256(secret));
    if (!ok) {
      await this.revoke(sessionId);
      throw new UnauthorizedException('Sign in again');
    }
    const next = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + this.refreshDays * 86_400_000);
    await this.db.system
      .update(authSessions)
      .set({ refreshHash: sha256(next).toString('hex'), lastUsedAt: new Date(), expiresAt })
      .where(eq(authSessions.id, sessionId));
    return {
      userId: session.userId,
      accessToken: await this.access(session.userId, sessionId),
      refreshToken: `${sessionId}.${next}`,
      refreshExpiresAt: expiresAt,
    };
  }

  async revoke(sessionId: string) {
    await this.db.system.update(authSessions).set({ revokedAt: new Date() }).where(eq(authSessions.id, sessionId));
  }
}
