import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { ConnectedSocket, MessageBody, OnGatewayConnection, OnGatewayInit, SubscribeMessage, WebSocketGateway } from '@nestjs/websockets';
import type { Namespace, Socket } from 'socket.io';
import { z } from 'zod';
import type { AccessTokenPayload, OrgContext } from '../../common/auth/auth.types';
import { MembershipResolver } from '../../common/auth/membership.resolver';
import { QueueEvents } from './queue.events';
import { QueueService } from './queue.service';

interface SocketData {
  userId: string;
  org: OrgContext;
}

/**
 * Staff real-time channel. Clients connect to the /queue namespace with
 * auth: { token: <access token>, orgId }, then emit "join" with a session id.
 * They receive "queue.changed" with a full snapshot carrying a version number; a client
 * that sees a gap simply uses the newer snapshot, so nobody drifts after a dropped connection.
 */
@WebSocketGateway({ namespace: '/queue', cors: { origin: true, credentials: true } })
export class QueueGateway implements OnGatewayInit, OnGatewayConnection {
  private readonly logger = new Logger(QueueGateway.name);

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly memberships: MembershipResolver,
    private readonly events: QueueEvents,
    private readonly queue: QueueService,
  ) {}

  afterInit(ns: Namespace) {
    this.events.attach(ns);
    ns.use((socket, next) => {
      void this.authenticate(socket)
        .then(() => next())
        .catch((err: Error) => next(err));
    });
  }

  private async authenticate(socket: Socket) {
    const auth = z.object({ token: z.string(), orgId: z.uuid() }).safeParse(socket.handshake.auth);
    if (!auth.success) throw new Error('unauthorized');
    const payload = await this.jwt
      .verifyAsync<AccessTokenPayload>(auth.data.token, { secret: this.config.getOrThrow('JWT_ACCESS_SECRET') })
      .catch(() => null);
    if (!payload) throw new Error('unauthorized');
    const org = await this.memberships.inOrg(payload.sub, auth.data.orgId);
    if (!org) throw new Error('forbidden');
    (socket.data as SocketData) = { userId: payload.sub, org };
  }

  handleConnection(socket: Socket) {
    this.logger.debug(`socket ${socket.id} connected`);
  }

  @SubscribeMessage('join')
  async join(@ConnectedSocket() socket: Socket, @MessageBody() body: { sessionId?: string }) {
    const sessionId = z.uuid().safeParse(body?.sessionId);
    if (!sessionId.success) return { ok: false, error: 'sessionId required' };
    const { org } = socket.data as SocketData;
    try {
      // Runs under row-level security: a session from another organization is simply not found.
      const snapshot = await this.queue.snapshot(org, sessionId.data);
      await socket.join(`session:${sessionId.data}`);
      return { ok: true, snapshot };
    } catch {
      return { ok: false, error: 'Session not found' };
    }
  }

  @SubscribeMessage('leave')
  async leave(@ConnectedSocket() socket: Socket, @MessageBody() body: { sessionId?: string }) {
    if (body?.sessionId) await socket.leave(`session:${body.sessionId}`);
    return { ok: true };
  }
}
