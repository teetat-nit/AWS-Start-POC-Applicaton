import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { SALES_CONFIG, loadSalesConfig } from './sales-config';

@Global()
@Module({
  // ConfigModule loads apps/orders/.env into process.env (locally). In AWS, ECS injects env vars.
  imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: process.env.NODE_ENV === 'production' })],
  providers: [{ provide: SALES_CONFIG, useFactory: () => loadSalesConfig(process.env) }],
  exports: [SALES_CONFIG],
})
export class SalesConfigModule {}
