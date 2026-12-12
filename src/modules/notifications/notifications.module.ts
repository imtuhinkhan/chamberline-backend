import { Global, Module } from '@nestjs/common';
import { NotificationsService } from './notifications.service';
import { ConsoleSmsProvider, SMS_PROVIDER } from './sms.provider';

@Global()
@Module({
  providers: [{ provide: SMS_PROVIDER, useClass: ConsoleSmsProvider }, NotificationsService],
  exports: [NotificationsService],
})
export class NotificationsModule {}
