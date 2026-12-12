import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import type { AppRequest, Role } from './auth.types';

export const IS_PUBLIC = 'isPublic';
/** Route needs no login. */
export const Public = () => SetMetadata(IS_PUBLIC, true);

export const ORG_ROLES = 'orgRoles';
/**
 * Route runs inside the organization named by the X-Org-Id header.
 * With roles given, the caller needs at least one of them there.
 */
export const InOrg = (...roles: Role[]) => SetMetadata(ORG_ROLES, roles);

/** Staff roles that run the desk: everyone except a plain doctor-only membership can still use the queue. */
export const DESK_ROLES: Role[] = ['owner', 'centre_admin', 'assistant', 'front_desk', 'doctor'];
export const ADMIN_ROLES: Role[] = ['owner', 'centre_admin'];

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext) => {
  return ctx.switchToHttp().getRequest<AppRequest>().user!;
});

export const CurrentOrg = createParamDecorator((_: unknown, ctx: ExecutionContext) => {
  return ctx.switchToHttp().getRequest<AppRequest>().org!;
});
