import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import type { AuthUser, OrgContext } from '../../common/auth/auth.types';
import { ADMIN_ROLES, CurrentOrg, CurrentUser, DESK_ROLES, InOrg } from '../../common/auth/decorators';
import { addDays, todayInDhaka } from '../../common/time';
import { ZodPipe, zBmdc, zDate, zName, zPhone } from '../../common/zod';
import { ChambersService } from './chambers.service';
import { DoctorsService } from './doctors.service';
import { OrganizationsService } from './organizations.service';
import { StaffService } from './staff.service';

const optText = (max = 200) => z.string().trim().max(max).nullish();

const orgSchema = z.object({ name: zName, address: optText(300), area: optText(), phone: optText(30) });
const createOrgSchema = orgSchema.extend({ type: z.enum(['practice', 'centre']) });
const chamberSchema = z.object({ name: zName, address: optText(300), area: optText(), room: optText(60), phone: optText(30) });
const doctorSchema = z.object({
  name: zName,
  bmdcNumber: zBmdc,
  phone: zPhone,
  specialty: optText(120),
  qualifications: optText(200),
});
const staffSchema = z.object({ name: zName, phone: zPhone, role: z.enum(['centre_admin', 'assistant', 'front_desk']) });
const rangeSchema = z.object({ from: zDate.optional(), to: zDate.optional() });

@ApiTags('organizations')
@ApiBearerAuth()
@Controller()
export class TenancyController {
  constructor(
    private readonly orgs: OrganizationsService,
    private readonly chambers: ChambersService,
    private readonly doctors: DoctorsService,
    private readonly staff: StaffService,
  ) {}

  // ----- Organizations -----

  /** Open a new practice (doctor) or centre. */
  @Post('organizations')
  createOrg(@CurrentUser() user: AuthUser, @Body(new ZodPipe(createOrgSchema)) body: z.infer<typeof createOrgSchema>) {
    const { type, ...rest } = body;
    return this.orgs.create(user.id, type, rest);
  }

  @Get('organization')
  @InOrg()
  current(@CurrentOrg() org: OrgContext) {
    return this.orgs.get(org);
  }

  @Patch('organization')
  @InOrg(...ADMIN_ROLES)
  updateOrg(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Body(new ZodPipe(orgSchema.partial())) body: Partial<z.infer<typeof orgSchema>>) {
    return this.orgs.update(org, user.id, body);
  }

  // ----- Chambers -----

  @Get('chambers')
  @InOrg(...DESK_ROLES)
  listChambers(@CurrentOrg() org: OrgContext) {
    return this.chambers.list(org);
  }

  @Post('chambers')
  @InOrg(...ADMIN_ROLES)
  createChamber(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Body(new ZodPipe(chamberSchema)) body: z.infer<typeof chamberSchema>) {
    return this.chambers.create(org, user.id, body);
  }

  @Patch('chambers/:id')
  @InOrg(...ADMIN_ROLES)
  updateChamber(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(chamberSchema.partial())) body: Partial<z.infer<typeof chamberSchema>>,
  ) {
    return this.chambers.update(org, user.id, id, body);
  }

  @Delete('chambers/:id')
  @InOrg(...ADMIN_ROLES)
  archiveChamber(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.chambers.archive(org, user.id, id);
  }

  // ----- Doctors in this organization -----

  @Get('doctors')
  @InOrg(...DESK_ROLES)
  listDoctors(@CurrentOrg() org: OrgContext) {
    return this.doctors.listInOrg(org);
  }

  /** Create an unclaimed doctor profile, or invite the doctor if their BMDC number already exists. */
  @Post('doctors')
  @InOrg(...ADMIN_ROLES)
  addDoctor(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Body(new ZodPipe(doctorSchema)) body: z.infer<typeof doctorSchema>) {
    return this.doctors.addToOrg(org, user.id, body);
  }

  @Patch('doctors/:doctorId')
  @InOrg(...ADMIN_ROLES)
  updateDoctor(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthUser,
    @Param('doctorId', ParseUUIDPipe) doctorId: string,
    @Body(new ZodPipe(doctorSchema.omit({ bmdcNumber: true }).partial())) body: Partial<z.infer<typeof doctorSchema>>,
  ) {
    return this.doctors.updateInOrg(org, user.id, doctorId, body);
  }

  @Delete('doctors/memberships/:membershipId')
  @InOrg(...ADMIN_ROLES)
  removeDoctor(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Param('membershipId', ParseUUIDPipe) id: string) {
    return this.doctors.endMembership(org, user.id, id);
  }

  // ----- Staff -----

  @Get('staff')
  @InOrg(...ADMIN_ROLES)
  listStaff(@CurrentOrg() org: OrgContext) {
    return this.staff.list(org);
  }

  @Post('staff')
  @InOrg(...ADMIN_ROLES)
  inviteStaff(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Body(new ZodPipe(staffSchema)) body: z.infer<typeof staffSchema>) {
    return this.staff.invite(org, user.id, body);
  }

  @Delete('staff/:membershipId')
  @InOrg(...ADMIN_ROLES)
  removeStaff(@CurrentOrg() org: OrgContext, @CurrentUser() user: AuthUser, @Param('membershipId', ParseUUIDPipe) id: string) {
    return this.staff.remove(org, user.id, id);
  }

  // ----- Me as a doctor, across organizations -----

  @Get('doctor/sessions')
  mySessions(@CurrentUser() user: AuthUser, @Query(new ZodPipe(rangeSchema)) q: z.infer<typeof rangeSchema>) {
    const from = q.from ?? todayInDhaka();
    const to = q.to ?? addDays(from, 7);
    return this.doctors.mySessions(user.id, from, to);
  }

  @Patch('doctor/profile')
  updateMyProfile(
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(z.object({ name: zName.optional(), specialty: optText(120), qualifications: optText(200) }))) body: { name?: string; specialty?: string | null; qualifications?: string | null },
  ) {
    return this.doctors.updateOwnProfile(user.id, body);
  }

  @Post('doctor/claims/:id/confirm')
  confirmClaim(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.doctors.confirmClaim(user.id, id);
  }

  @Post('doctor/claims/:id/decline')
  declineClaim(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.doctors.declineClaim(user.id, id);
  }

  // ----- Invitations addressed to me -----

  @Get('invitations')
  invitations(@CurrentUser() user: AuthUser) {
    return this.staff.invitationsFor(user.id);
  }

  @Post('invitations/:id/accept')
  accept(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.staff.respond(user.id, id, true);
  }

  @Post('invitations/:id/decline')
  decline(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.staff.respond(user.id, id, false);
  }
}
