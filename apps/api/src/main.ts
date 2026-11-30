import './tracing'; // first: OpenTelemetry must load before http/express/AWS SDK
import 'reflect-metadata';
import { ConsoleLogger, Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { JsonLogger } from '@happy-path/platform';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { APP_CONFIG, type AppConfig } from './config/app-config';
import { serveSpa } from './web-hosting';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    // JSON logs with trace IDs in AWS (CloudWatch <-> X-Ray), readable logs locally.
    logger: process.env.NODE_ENV === 'production' ? new JsonLogger('identity') : new ConsoleLogger(),
  });
  const config = app.get<AppConfig>(APP_CONFIG);

  // Behind CloudFront + ALB in AWS, Vite proxy locally. Needed for correct client IP (throttling).
  app.set('trust proxy', config.trustProxyHops);
  app.disable('x-powered-by');
  app.use(
    helmet({
      // Over plain HTTP (dev-only ALB hosting) these would make browsers try https and break the app.
      contentSecurityPolicy: { directives: { upgradeInsecureRequests: config.httpsOnly ? [] : null } },
      strictTransportSecurity: config.httpsOnly,
    }),
  );
  app.use(cookieParser());
  app.setGlobalPrefix('api');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  // The SPA is served from the same origin (Vite proxy / CloudFront), so CORS is only for that origin.
  app.enableCors({ origin: config.publicUrl, credentials: true });
  if (config.webDir) serveSpa(app, config.webDir);
  app.enableShutdownHooks();

  await app.listen(config.port, '0.0.0.0');
  new Logger('Bootstrap').log(`Identity service listening on port ${config.port}`);
}

void bootstrap();
