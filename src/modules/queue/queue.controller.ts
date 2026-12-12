import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import type { AuthUser, OrgContext } from '../../common/auth/auth.types';
import { CurrentOrg, CurrentUser, DESK_ROLES, InOrg } from '../../common/auth/decorators';
import { ZodPipe, zName, zPhone } from '../../common/zod';
import { QueueService } from './queue.service';

const addSchema = z.object({
  patient: z.object({
    name: zName,
    phone: zPhone.nullish(),
    ageYears: z.coerce.number().int().min(0).max(130).nullish(),
    sex: z.enum(['female', 'male', 'other']).nullish(),
  }),
  source: z.enum(['walk_in', 'phone', 'online']).default('walk_in'),
});
const delaySchema = z.object({ minutes: z.coerce.number().int().min(0).max(300), note: z.string().trim().max(160).nullish() });
const statusSchema = z.object({ status: z.enum(['open', 'paused', 'closed', 'cancelled']) });
const idemKey = z.string().trim().min(8).max(100).optional();

@ApiTags('queue')
@ApiBearerAuth()
@Controller()
export class QueueController {
  constructor(private readonly queue: QueueService) {}

  @Get('sessions/:id/queue')
  @InOrg(...DESK_ROLES)
  snapshot(@CurrentOrg() org: OrgContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.queue.snapshot(org, id);
  }

  /** Add a patient; the server assigns the next number. Send an Idempotency-Key so a retry never makes a second serial. */
  @Post('sessions/:id/serials')
  @InOrg(...DESK_ROLES)
  add(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(addSchema)) body: z.infer<typeof addSchema>,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.queue.addSerial(org, user.id, id, body, idemKey.parse(key));
  }

  @Post('sessions/:id/call-next')
  @HttpCode(200)
  @InOrg(...DESK_ROLES)
  callNext(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.queue.callNext(org, user.id, id);
  }

  @Post('sessions/:id/status')
  @HttpCode(200)
  @InOrg(...DESK_ROLES)
  status(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(statusSchema)) body: z.infer<typeof statusSchema>) {
    return this.queue.setStatus(org, user.id, id, body.status);
  }

  @Post('sessions/:id/delay')
  @HttpCode(200)
  @InOrg(...DESK_ROLES)
  delay(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(delaySchema)) body: z.infer<typeof delaySchema>) {
    return this.queue.delay(org, user.id, id, body.minutes, body.note ?? null);
  }

  @Post('serials/:id/call')
  @HttpCode(200)
  @InOrg(...DESK_ROLES)
  call(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.queue.call(org, user.id, id);
  }

  @Post('serials/:id/complete')
  @HttpCode(200)
  @InOrg(...DESK_ROLES)
  complete(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.queue.complete(org, user.id, id);
  }

  @Post('serials/:id/no-show')
  @HttpCode(200)
  @InOrg(...DESK_ROLES)
  noShow(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(z.object({ moveToEnd: z.boolean().default(false) }))) body: { moveToEnd: boolean },
  ) {
    return this.queue.noShow(org, user.id, id, body.moveToEnd);
  }

  @Post('serials/:id/restore')
  @HttpCode(200)
  @InOrg(...DESK_ROLES)
  restore(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.queue.restore(org, user.id, id);
  }

  @Post('serials/:id/cancel')
  @HttpCode(200)
  @InOrg(...DESK_ROLES)
  cancel(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.queue.cancel(org, user.id, id);
  }

  @Get('patients')
  @InOrg(...DESK_ROLES)
  patients(@CurrentOrg() org: OrgContext, @Query(new ZodPipe(z.object({ q: z.string().trim().min(2).max(60) }))) q: { q: string }) {
    return this.queue.searchPatients(org, q.q);
  }
}
