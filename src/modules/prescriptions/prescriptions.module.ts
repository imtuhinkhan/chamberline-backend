import { Module } from '@nestjs/common';
import { PatientsModule } from '../patients/patients.module';
import { PrescriptionsController } from './prescriptions.controller';
import { PrescriptionsService } from './prescriptions.service';

@Module({ imports: [PatientsModule], controllers: [PrescriptionsController], providers: [PrescriptionsService] })
export class PrescriptionsModule {}
