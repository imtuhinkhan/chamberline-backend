import { Body, Controller, Get, Headers, HttpCode, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { AuthUser } from '../../common/auth/auth.types';
import { CurrentUser, Public } from '../../common/auth/decorators';
import { ZodPipe, zBmdc, zName, zOtp, zPassword, zPhone } from '../../common/zod';
import { AuthService } from './auth.service';
import { OtpService } from './otp.service';
import { TokenService, type TokenPair } from './token.service';

const REFRESH_COOKIE = 'cl_refresh';

const otpSchema = z.object({ phone: zPhone, purpose: z.enum(['signup', 'login', 'reset']) });
const base = z.object({ phone: zPhone, code: zOtp, name: zName, password: zPassword });
const orgSignupSchema = base.extend({
  organization: z.object({
    name: zName,
    address: z.string().trim().max(300).nullish(),
    area: z.string().trim().max(120).nullish(),
    phone: z.string().trim().max(30).nullish(),
  }),
});
const doctorSignupSchema = base.extend({ bmdcNumber: zBmdc, specialty: z.string().trim().max(120).nullish() });
const loginSchema = z.object({ phone: zPhone, password: z.string().min(1).max(128) });
const otpLoginSchema = z.object({ phone: zPhone, code: zOtp });
const resetSchema = z.object({ phone: zPhone, code: zOtp, password: zPassword });

/**
 * Web clients get the refresh token as an httpOnly cookie scoped to /api/v1/auth.
 * The Flutter app sends `X-Client: mobile` and gets it in the body instead, to keep in secure storage.
 */
@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly otp: OtpService,
    private readonly tokens: TokenService,
    private readonly config: ConfigService,
  ) {}

  private respond(res: Response, client: string | undefined, tokens: TokenPair, extra: Record<string, unknown> = {}) {
    const mobile = client === 'mobile';
    if (!mobile) {
      res.cookie(REFRESH_COOKIE, tokens.refreshToken, {
        httpOnly: true,
        secure: this.config.get('NODE_ENV') === 'production',
        sameSite: 'lax',
        path: '/api/v1/auth',
        expires: tokens.refreshExpiresAt,
      });
    }
    return { accessToken: tokens.accessToken, ...(mobile ? { refreshToken: tokens.refreshToken } : {}), ...extra };
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('otp')
  @HttpCode(200)
  requestOtp(@Body(new ZodPipe(otpSchema)) body: z.infer<typeof otpSchema>) {
    return this.otp.request(body.phone, body.purpose).then((r) => ({ sent: true, ...r }));
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('signup/organization')
  async signupOrganization(
    @Body(new ZodPipe(orgSignupSchema)) body: z.infer<typeof orgSignupSchema>,
    @Headers('x-client') client: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { tokens, orgId } = await this.auth.signupOrganization(body);
    return this.respond(res, client, tokens, { orgId });
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('signup/doctor')
  async signupDoctor(
    @Body(new ZodPipe(doctorSignupSchema)) body: z.infer<typeof doctorSignupSchema>,
    @Headers('x-client') client: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { tokens, doctor } = await this.auth.signupDoctor(body);
    return this.respond(res, client, tokens, { doctor });
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('login')
  @HttpCode(200)
  async login(@Body(new ZodPipe(loginSchema)) body: z.infer<typeof loginSchema>, @Headers('x-client') client: string | undefined, @Res({ passthrough: true }) res: Response) {
    return this.respond(res, client, await this.auth.loginWithPassword(body.phone, body.password));
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('login/otp')
  @HttpCode(200)
  async loginOtp(@Body(new ZodPipe(otpLoginSchema)) body: z.infer<typeof otpLoginSchema>, @Headers('x-client') client: string | undefined, @Res({ passthrough: true }) res: Response) {
    return this.respond(res, client, await this.auth.loginWithOtp(body.phone, body.code));
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('password/reset')
  @HttpCode(200)
  async reset(@Body(new ZodPipe(resetSchema)) body: z.infer<typeof resetSchema>, @Headers('x-client') client: string | undefined, @Res({ passthrough: true }) res: Response) {
    return this.respond(res, client, await this.auth.resetPassword(body.phone, body.code, body.password));
  }

  @Public()
  @Post('refresh')
  @HttpCode(200)
  async refresh(@Req() req: Request, @Headers('x-client') client: string | undefined, @Res({ passthrough: true }) res: Response) {
    const token = (req.cookies?.[REFRESH_COOKIE] as string | undefined) ?? (req.body as { refreshToken?: string } | undefined)?.refreshToken;
    if (!token) throw new UnauthorizedException('Sign in again');
    return this.respond(res, client, await this.tokens.rotate(token));
  }

  @Post('logout')
  @HttpCode(200)
  async logout(@CurrentUser() user: AuthUser, @Res({ passthrough: true }) res: Response) {
    await this.tokens.revoke(user.sessionId);
    res.clearCookie(REFRESH_COOKIE, { path: '/api/v1/auth' });
    return { ok: true };
  }
}

@ApiTags('auth')
@Controller('me')
export class MeController {
  constructor(private readonly auth: AuthService) {}

  @Get()
  me(@CurrentUser() user: AuthUser) {
    return this.auth.me(user.id);
  }
}
