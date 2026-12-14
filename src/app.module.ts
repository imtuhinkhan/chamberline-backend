import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AuthGuard } from './common/auth/auth.guard';
import { MembershipResolver } from './common/auth/membership.resolver';
import { requestContextMiddleware } from './common/request-context';
import { DatabaseModule } from './database/database.module';
import { AuditModule } from './modules/audit/audit.module';
import { CacheModule } from './modules/cache/cache.module';
import { HealthController } from './modules/health/health.controller';
import { IdentityModule } from './modules/identity/identity.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { PatientsModule } from './modules/patients/patients.module';
import { PrescriptionsModule } from './modules/prescriptions/prescriptions.module';
import { PublicModule } from './modules/public/public.module';
import { QueueModule } from './modules/queue/queue.module';
import { SchedulingModule } from './modules/scheduling/scheduling.module';
import { TenancyModule } from './modules/tenancy/tenancy.module';
import { Global } from '@nestjs/common';

/** Auth pieces every module's guard and gateway need. */
@Global()
@Module({
  imports: [JwtModule.register({})],
  providers: [MembershipResolver],
  exports: [MembershipResolver, JwtModule],
})
class AuthCoreModule {}

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: ['.env'] }),
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 240 }]),
    DatabaseModule,
    AuthCoreModule,
    CacheModule,
    AuditModule,
    NotificationsModule,
    IdentityModule,
    TenancyModule,
    SchedulingModule,
    QueueModule,
    PatientsModule,
    PrescriptionsModule,
    PublicModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(requestContextMiddleware).forRoutes('*');
  }
}
