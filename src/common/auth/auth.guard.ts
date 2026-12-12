import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import type { AccessTokenPayload, AppRequest, Role } from './auth.types';
import { IS_PUBLIC, ORG_ROLES } from './decorators';
import { MembershipResolver } from './membership.resolver';

/**
 * Global guard. Checks the bearer access token unless the route is @Public(), then, for
 * @InOrg() routes, resolves the X-Org-Id header to a membership and checks the role.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly memberships: MembershipResolver,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;

    const req = context.switchToHttp().getRequest<AppRequest>();
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw new UnauthorizedException('Sign in to continue');
    try {
      const payload = await this.jwt.verifyAsync<AccessTokenPayload>(header.slice(7), {
        secret: this.config.getOrThrow('JWT_ACCESS_SECRET'),
      });
      req.user = { id: payload.sub, sessionId: payload.sid };
    } catch {
      throw new UnauthorizedException('Your sign-in has expired');
    }

    const roles = this.reflector.getAllAndOverride<Role[] | undefined>(ORG_ROLES, targets);
    if (roles === undefined) return true;

    const orgId = req.headers['x-org-id'];
    if (typeof orgId !== 'string' || !z.uuid().safeParse(orgId).success) {
      throw new ForbiddenException('Choose a chamber or centre first');
    }
    const org = await this.memberships.inOrg(req.user.id, orgId);
    if (!org) throw new ForbiddenException('You are not a member of this organization');
    if (roles.length > 0 && !org.roles.some((r) => roles.includes(r))) {
      throw new ForbiddenException('Your role cannot do this here');
    }
    req.org = org;
    return true;
  }
}
