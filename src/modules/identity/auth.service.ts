import { ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import * as argon2 from 'argon2';
import { eq } from 'drizzle-orm';
import { MembershipResolver } from '../../common/auth/membership.resolver';
import { DatabaseService } from '../../database/database.service';
import { users } from '../../database/schema';
import { DoctorsService, type DoctorSignupResult } from '../tenancy/doctors.service';
import { OrganizationsService, type OrgInput } from '../tenancy/organizations.service';
import { StaffService } from '../tenancy/staff.service';
import { OtpService } from './otp.service';
import { TokenService } from './token.service';

const ARGON = { type: argon2.argon2id } as const;

interface BaseSignup {
  phone: string;
  code: string;
  name: string;
  password: string;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly db: DatabaseService,
    private readonly otp: OtpService,
    private readonly tokens: TokenService,
    private readonly orgs: OrganizationsService,
    private readonly doctors: DoctorsService,
    private readonly staff: StaffService,
    private readonly memberships: MembershipResolver,
  ) {}

  private async assertPhoneFree(phone: string) {
    const [existing] = await this.db.system.select({ id: users.id }).from(users).where(eq(users.phone, phone));
    if (existing) throw new ConflictException('An account with this number already exists. Sign in instead.');
  }

  /** Organization path: a centre admin signs up and the centre is created with them as owner. */
  async signupOrganization(input: BaseSignup & { organization: OrgInput }) {
    await this.assertPhoneFree(input.phone);
    await this.otp.verify(input.phone, 'signup', input.code);
    const passwordHash = await argon2.hash(input.password, ARGON);
    const { user, org } = await this.db.system.transaction(async (tx) => {
      const [user] = await tx.insert(users).values({ phone: input.phone, name: input.name, passwordHash, phoneVerifiedAt: new Date() }).returning();
      const org = await this.orgs.create(user.id, 'centre', input.organization, tx);
      return { user, org };
    });
    return { tokens: await this.tokens.issue(user.id), orgId: org.id };
  }

  /** Individual doctor path: sign up, then match an unclaimed profile by BMDC number and phone. */
  async signupDoctor(input: BaseSignup & { bmdcNumber: string; specialty?: string | null }) {
    await this.assertPhoneFree(input.phone);
    await this.otp.verify(input.phone, 'signup', input.code);
    const passwordHash = await argon2.hash(input.password, ARGON);
    const { user, doctor } = await this.db.system.transaction(async (tx) => {
      const [user] = await tx.insert(users).values({ phone: input.phone, name: input.name, passwordHash, phoneVerifiedAt: new Date() }).returning();
      const doctor: DoctorSignupResult = await this.doctors.matchOnSignup(tx, user, {
        name: input.name,
        bmdcNumber: input.bmdcNumber,
        specialty: input.specialty,
      });
      return { user, doctor };
    });
    return { tokens: await this.tokens.issue(user.id), doctor };
  }

  async loginWithPassword(phone: string, password: string) {
    const [user] = await this.db.system.select().from(users).where(eq(users.phone, phone));
    // Same message and similar timing whether the number exists or not.
    const hash = user?.passwordHash ?? '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b+dWRWJTmaaJObG';
    const ok = await argon2.verify(hash, password).catch(() => false);
    if (!user || !ok) throw new UnauthorizedException('That phone number and password do not match');
    return this.tokens.issue(user.id);
  }

  async loginWithOtp(phone: string, code: string) {
    const [user] = await this.db.system.select({ id: users.id }).from(users).where(eq(users.phone, phone));
    if (!user) throw new UnauthorizedException('No account uses this number yet');
    await this.otp.verify(phone, 'login', code);
    return this.tokens.issue(user.id);
  }

  async resetPassword(phone: string, code: string, password: string) {
    const [user] = await this.db.system.select({ id: users.id }).from(users).where(eq(users.phone, phone));
    if (!user) throw new UnauthorizedException('No account uses this number yet');
    await this.otp.verify(phone, 'reset', code);
    await this.db.system.update(users).set({ passwordHash: await argon2.hash(password, ARGON), updatedAt: new Date() }).where(eq(users.id, user.id));
    return this.tokens.issue(user.id);
  }

  /** Everything the apps need after sign-in to decide where to send the person. */
  async me(userId: string) {
    const [user] = await this.db.system
      .select({ id: users.id, name: users.name, phone: users.phone, createdAt: users.createdAt })
      .from(users)
      .where(eq(users.id, userId));
    if (!user) throw new UnauthorizedException('Sign in again');
    const [doctor, organizations, invitations, claims] = await Promise.all([
      this.doctors.profileFor(userId),
      this.memberships.forUser(userId),
      this.staff.invitationsFor(userId),
      this.doctors.myClaims(userId),
    ]);
    return {
      user,
      doctor: doctor && { id: doctor.id, name: doctor.name, bmdcNumber: doctor.bmdcNumber, specialty: doctor.specialty, qualifications: doctor.qualifications },
      organizations,
      invitations,
      claims,
    };
  }
}
