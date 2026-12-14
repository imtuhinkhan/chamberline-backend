import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import type { AuthUser, OrgContext } from '../../common/auth/auth.types';
import { CurrentOrg, CurrentUser, DESK_ROLES, InOrg } from '../../common/auth/decorators';
import { ZodPipe, zUuid } from '../../common/zod';
import { draftContentSchema } from './prescription.content';
import { PrescriptionsService } from './prescriptions.service';

const createSchema = z.object({ patientId: zUuid, serialId: zUuid.nullish(), content: draftContentSchema.optional() });
// Drafts save as the doctor types, so they take the lenient schema. Finalize re-checks strictly.
const contentBody = z.object({ content: draftContentSchema });
const finalizeBody = z.object({ content: draftContentSchema.optional() });

@ApiTags('prescriptions')
@ApiBearerAuth()
@Controller()
export class PrescriptionsController {
  constructor(private readonly rx: PrescriptionsService) {}

  @Get('patients/:id/prescriptions')
  @InOrg(...DESK_ROLES)
  forPatient(@CurrentOrg() org: OrgContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.rx.listForPatient(org, id);
  }

  @Get('serials/:id/prescription')
  @InOrg(...DESK_ROLES)
  forSerial(@CurrentOrg() org: OrgContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.rx.forSerial(org, id);
  }

  /** Start a draft (doctors only). Returns the existing draft when one is open for the same serial. */
  @Post('prescriptions')
  @InOrg('doctor')
  create(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Body(new ZodPipe(createSchema)) body: z.infer<typeof createSchema>) {
    return this.rx.create(org, user.id, body);
  }

  @Get('prescriptions/:id')
  @InOrg(...DESK_ROLES)
  get(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.rx.get(org, user.id, id);
  }

  @Patch('prescriptions/:id')
  @InOrg('doctor')
  update(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(contentBody)) body: z.infer<typeof contentBody>) {
    return this.rx.update(org, user.id, id, body.content);
  }

  @Post('prescriptions/:id/finalize')
  @HttpCode(200)
  @InOrg('doctor')
  finalize(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodPipe(finalizeBody)) body: z.infer<typeof finalizeBody>) {
    return this.rx.finalize(org, user.id, id, body.content);
  }

  @Post('prescriptions/:id/amend')
  @InOrg('doctor')
  amend(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.rx.amend(org, user.id, id);
  }

  @Post('prescriptions/:id/discard')
  @HttpCode(200)
  @InOrg('doctor')
  discard(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.rx.discard(org, user.id, id);
  }

  /** The calling doctor's own medicines, most used first, for autocomplete. */
  @Get('prescriptions-medicines')
  @InOrg('doctor')
  medicines(@CurrentOrg() org: OrgContext, @Query(new ZodPipe(z.object({ q: z.string().trim().max(60).default('') }))) q: { q: string }) {
    return this.rx.medicines(org, q.q);
  }
}
