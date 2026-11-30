import './tracing'; // first: OpenTelemetry must load before http/express/AWS SDK
import 'reflect-metadata';
import { ConsoleLogger, Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { JsonLogger } from '@happy-path/platform';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { SALES_CONFIG, type SalesConfig } from './config/sales-config';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: process.env.NODE_ENV === 'production' ? new JsonLogger('sales') : new ConsoleLogger(),
  });
  const config = app.get<SalesConfig>(SALES_CONFIG);

  app.set('trust proxy', config.trustProxyHops);
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(cookieParser()); // reads the access_token cookie set by the identity service (same origin)
  app.setGlobalPrefix('api/sales');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.enableCors({ origin: config.publicUrl, credentials: true });
  app.enableShutdownHooks();

  await app.listen(config.port, '0.0.0.0');
  new Logger('Bootstrap').log(`Sales service listening on port ${config.port}`);
}

void bootstrap();
