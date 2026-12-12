import { Module } from '@nestjs/common';
import { QueueController } from './queue.controller';
import { QueueEvents } from './queue.events';
import { QueueGateway } from './queue.gateway';
import { QueueService } from './queue.service';

@Module({
  controllers: [QueueController],
  providers: [QueueService, QueueEvents, QueueGateway],
  exports: [QueueService],
})
export class QueueModule {}
