import { Injectable, Logger } from '@nestjs/common';
import type { Namespace } from 'socket.io';
import { CacheService } from '../cache/cache.service';

/**
 * Pushes queue snapshots to every screen watching a session (room "session:<id>").
 * With the Redis adapter configured in main.ts, the emit reaches clients on every API process.
 */
@Injectable()
export class QueueEvents {
  private readonly logger = new Logger(QueueEvents.name);
  private ns: Namespace | null = null;

  constructor(private readonly cache: CacheService) {}

  attach(ns: Namespace) {
    this.ns = ns;
  }

  publish(sessionId: string, snapshot: { session: { version: number } }) {
    void this.cache.del(`public:session:${sessionId}`);
    if (!this.ns) return;
    this.ns.to(`session:${sessionId}`).emit('queue.changed', snapshot);
    this.logger.debug(`queue.changed session=${sessionId} v=${snapshot.session.version}`);
  }
}
