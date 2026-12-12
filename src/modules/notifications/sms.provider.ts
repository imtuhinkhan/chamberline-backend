import { Logger } from '@nestjs/common';

export interface SmsProvider {
  readonly name: string;
  send(to: string, text: string): Promise<{ id: string }>;
}

export const SMS_PROVIDER = Symbol('SMS_PROVIDER');

/** Development provider: writes the message to the log instead of sending it. */
export class ConsoleSmsProvider implements SmsProvider {
  readonly name = 'console';
  private readonly logger = new Logger('SMS');
  async send(to: string, text: string) {
    this.logger.log(`to ${to}: ${text}`);
    return { id: `console-${Date.now()}` };
  }
}
