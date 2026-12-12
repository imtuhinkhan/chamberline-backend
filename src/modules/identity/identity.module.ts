import { Module } from '@nestjs/common';
import { TenancyModule } from '../tenancy/tenancy.module';
import { AuthController, MeController } from './auth.controller';
import { AuthService } from './auth.service';
import { OtpService } from './otp.service';
import { TokenService } from './token.service';

@Module({
  imports: [TenancyModule],
  controllers: [AuthController, MeController],
  providers: [AuthService, OtpService, TokenService],
})
export class IdentityModule {}
