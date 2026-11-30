import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { DomainExceptionFilter, RequestLoggingMiddleware } from '@happy-path/platform';
import { AuthModule } from './auth/auth.module';
import { AppConfigModule } from './config/app-config.module';
import { HealthController } from './health/health.controller';
import { IamModule } from './iam/iam.module';
import { IdentityStoreModule } from './storage/identity-store.module';

@Module({
  imports: [
    AppConfigModule,
    IdentityStoreModule,
    // Default: 100 requests / minute / client IP, per task (in memory). See README "Production hardening".
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 100 }]),
    IamModule,
    AuthModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_FILTER, useClass: DomainExceptionFilter },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestLoggingMiddleware).forRoutes('*path');
  }
}
