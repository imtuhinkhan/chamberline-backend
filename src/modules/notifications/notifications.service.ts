import { Inject, Injectable, Logger } from '@nestjs/common';
import { SMS_PROVIDER, type SmsProvider } from './sms.provider';

/**
 * Sends patient and staff SMS. For now it sends in the background of the request.
 * Next step (see progress.md): move sends to a BullMQ worker with a second gateway as fallback,
 * delivery-report webhooks and the per-doctor monthly SMS quota.
 * An SMS never carries a diagnosis or medicine, only a link with an unguessable token.
 */
@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(@Inject(SMS_PROVIDER) private readonly sms: SmsProvider) {}

  sendLater(to: string, text: string) {
    void this.sms.send(to, text).catch((err: unknown) => this.logger.warn(`SMS to ${to} failed: ${String(err)}`));
  }

  async sendNow(to: string, text: string) {
    return this.sms.send(to, text);
  }
}
