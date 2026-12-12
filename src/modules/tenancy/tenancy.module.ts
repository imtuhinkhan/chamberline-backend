import { Module } from '@nestjs/common';
import { ChambersService } from './chambers.service';
import { DoctorsService } from './doctors.service';
import { OrganizationsService } from './organizations.service';
import { StaffService } from './staff.service';
import { TenancyController } from './tenancy.controller';

@Module({
  controllers: [TenancyController],
  providers: [OrganizationsService, ChambersService, DoctorsService, StaffService],
  exports: [OrganizationsService, DoctorsService, StaffService],
})
export class TenancyModule {}
