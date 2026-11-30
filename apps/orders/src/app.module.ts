import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import {
  AccessTokenGuard,
  DomainExceptionFilter,
  JwtTokenVerifier,
  RequestLoggingMiddleware,
  TokenVerifier,
} from '@happy-path/platform';
import { SALES_CONFIG, type SalesConfig } from './config/sales-config';
import { SalesConfigModule } from './config/sales-config.module';
import { CustomersController, CustomersService } from './customers/customers';
import { HealthController } from './health/health.controller';
import { OrdersController } from './orders/orders.controller';
import { OrdersService } from './orders/orders.service';
import { ProductsController, ProductsService } from './products/products';
import { SalesStoreModule } from './storage/sales-store.module';

@Module({
  imports: [SalesConfigModule, SalesStoreModule, ThrottlerModule.forRoot([{ ttl: 60_000, limit: 300 }])],
  controllers: [HealthController, CustomersController, ProductsController, OrdersController],
  providers: [
    CustomersService,
    ProductsService,
    OrdersService,
    {
      // Verify-only: this service holds the PUBLIC key and can never mint tokens.
      provide: TokenVerifier,
      inject: [SALES_CONFIG],
      useFactory: (config: SalesConfig) =>
        config.auth.kmsKeyId
          ? JwtTokenVerifier.fromKms(config.auth.kmsKeyId, config.db.region)
          : JwtTokenVerifier.fromJwksUrl(config.auth.jwksUrl),
    },
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: AccessTokenGuard },
    { provide: APP_FILTER, useClass: DomainExceptionFilter },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestLoggingMiddleware).forRoutes('*path');
  }
}
