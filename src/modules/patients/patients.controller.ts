import { Body, Controller, Delete, Get, Header, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import type { AuthUser, OrgContext } from '../../common/auth/auth.types';
import { ADMIN_ROLES, CurrentOrg, CurrentUser, DESK_ROLES, InOrg } from '../../common/auth/decorators';
import { ZodPipe, zDate, zName, zPhone, zUuid } from '../../common/zod';
import { PatientsService } from './patients.service';

const patientSchema = z.object({
  name: zName,
  phone: zPhone.nullish(),
  ageYears: z.coerce.number().int().min(0).max(130).nullish(),
  sex: z.enum(['female', 'male', 'other']).nullish(),
});
const listSchema = z.object({
  q: z.string().trim().max(60).optional(),
  doctorId: zUuid.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(5).max(100).default(25),
});
const appointmentsSchema = z.object({
  from: zDate.optional(),
  to: zDate.optional(),
  doctorId: zUuid.optional(),
  q: z.string().trim().max(60).optional(),
  include: z.enum(['active', 'all']).default('active'),
});

@ApiTags('patients')
@ApiBearerAuth()
@Controller()
export class PatientsController {
  constructor(private readonly patients: PatientsService) {}

  /** The organization's patients with visit count and last visit, newest first. */
  @Get('patients')
  @InOrg(...DESK_ROLES)
  list(@CurrentOrg() org: OrgContext, @Query(new ZodPipe(listSchema)) q: z.infer<typeof listSchema>) {
    return this.patients.list(org, q);
  }

  /** A few matches by phone or name, for the "Give a serial" form. */
  @Get('patients/lookup')
  @InOrg(...DESK_ROLES)
  lookup(@CurrentOrg() org: OrgContext, @Query(new ZodPipe(z.object({ q: z.string().trim().min(2).max(60) }))) q: { q: string }) {
    return this.patients.lookup(org, q.q);
  }

  @Get('patients/export.csv')
  @InOrg(...ADMIN_ROLES)
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="patients.csv"')
  @Header('Cache-Control', 'no-store')
  export(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser) {
    return this.patients.exportCsv(org, user.id);
  }

  @Post('patients')
  @InOrg(...DESK_ROLES)
  create(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Body(new ZodPipe(patientSchema)) body: z.infer<typeof patientSchema>) {
    return this.patients.create(org, user.id, body);
  }

  @Get('patients/:id')
  @InOrg(...DESK_ROLES)
  detail(@CurrentOrg() org: OrgContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.patients.detail(org, id);
  }

  @Patch('patients/:id')
  @InOrg(...DESK_ROLES)
  update(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(patientSchema.partial())) body: Partial<z.infer<typeof patientSchema>>,
  ) {
    return this.patients.update(org, user.id, id, body);
  }

  /** Record that the patient agreed to the privacy notice. Needed before a prescription is written. */
  @Post('patients/:id/consent')
  @InOrg(...DESK_ROLES)
  consent(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.patients.recordConsent(org, user.id, id);
  }

  @Delete('patients/:id/consent')
  @InOrg(...DESK_ROLES)
  withdraw(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.patients.withdrawConsent(org, user.id, id);
  }

  /** Booked serials from today on. Book with POST /sessions/:id/serials; move with POST /serials/:id/move. */
  @Get('appointments')
  @InOrg(...DESK_ROLES)
  appointments(@CurrentOrg() org: OrgContext, @Query(new ZodPipe(appointmentsSchema)) q: z.infer<typeof appointmentsSchema>) {
    return this.patients.appointments(org, q);
  }
}
