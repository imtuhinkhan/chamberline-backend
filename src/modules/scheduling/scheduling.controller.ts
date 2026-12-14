import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import type { AuthUser, OrgContext } from '../../common/auth/auth.types';
import { ADMIN_ROLES, CurrentOrg, CurrentUser, DESK_ROLES, InOrg } from '../../common/auth/decorators';
import { todayInDhaka } from '../../common/time';
import { ZodPipe, zDate, zTime, zUuid } from '../../common/zod';
import { SchedulingService } from './scheduling.service';

const cap = z.coerce.number().int().min(1).max(500);
const scheduleSchema = z.object({
  chamberId: zUuid,
  doctorId: zUuid,
  weekday: z.coerce.number().int().min(0).max(6),
  startTime: zTime,
  endTime: zTime.nullish(),
  dailyCap: cap,
  bookingOpen: z.boolean().optional(),
});
const scheduleUpdate = scheduleSchema.omit({ chamberId: true, doctorId: true }).partial();
const sessionSchema = z.object({ chamberId: zUuid, doctorId: zUuid, date: zDate, startTime: zTime, endTime: zTime.nullish(), cap });
const sessionUpdate = z.object({ cap: cap.optional(), startTime: zTime.optional(), endTime: zTime.nullish() });

/** Sessions management for desk roles; front desk staff can add a one-off sitting. */
const SESSION_EDITORS = [...ADMIN_ROLES, 'front_desk' as const];

@ApiTags('scheduling')
@ApiBearerAuth()
@Controller()
export class SchedulingController {
  constructor(private readonly scheduling: SchedulingService) {}

  @Get('schedules')
  @InOrg(...DESK_ROLES)
  list(@CurrentOrg() org: OrgContext) {
    return this.scheduling.listSchedules(org);
  }

  @Post('schedules')
  @InOrg(...SESSION_EDITORS)
  create(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Body(new ZodPipe(scheduleSchema)) body: z.infer<typeof scheduleSchema>) {
    return this.scheduling.createSchedule(org, user.id, body);
  }

  @Patch('schedules/:id')
  @InOrg(...SESSION_EDITORS)
  update(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(scheduleUpdate)) body: z.infer<typeof scheduleUpdate>,
  ) {
    return this.scheduling.updateSchedule(org, user.id, id, body);
  }

  @Delete('schedules/:id')
  @InOrg(...SESSION_EDITORS)
  archive(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.scheduling.archiveSchedule(org, user.id, id);
  }

  /** The day's sittings, created from the weekly schedules on first read. */
  @Get('sessions')
  @InOrg(...DESK_ROLES)
  sessions(@CurrentOrg() org: OrgContext, @Query(new ZodPipe(z.object({ date: zDate.optional() }))) q: { date?: string }) {
    return this.scheduling.listSessions(org, q.date ?? todayInDhaka());
  }

  @Post('sessions')
  @InOrg(...SESSION_EDITORS)
  createSession(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Body(new ZodPipe(sessionSchema)) body: z.infer<typeof sessionSchema>) {
    return this.scheduling.createSession(org, user.id, body);
  }

  @Patch('sessions/:id')
  @InOrg(...SESSION_EDITORS)
  updateSession(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(sessionUpdate)) body: z.infer<typeof sessionUpdate>,
  ) {
    return this.scheduling.updateSession(org, user.id, id, body);
  }

  /** Sittings open for booking from today (or `from`) for `days` days, generated from the weekly schedules. */
  @Get('sittings/bookable')
  @InOrg(...DESK_ROLES)
  bookable(
    @CurrentOrg() org: OrgContext,
    @Query(new ZodPipe(z.object({ doctorId: zUuid.optional(), from: zDate.optional(), days: z.coerce.number().int().min(1).max(31).default(14) })))
    q: { doctorId?: string; from?: string; days: number },
  ) {
    return this.scheduling.bookableSittings(org, q);
  }
}
