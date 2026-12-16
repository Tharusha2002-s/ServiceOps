import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { ValidationPipe, Logger } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import * as cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { ConfigService } from '@nestjs/config';

async function bootstrap() {
  const logger = new Logger('ServiceOpsBootstrap');
  if (process.env.NODE_ENV === 'production') {
    const required = [
      'DATABASE_URL',
      'JWT_ACCESS_SECRET',
      'JWT_REFRESH_SECRET',
      'COOKIE_SECRET',
      'ADMIN_EMAIL',
      'ADMIN_PASSWORD',
      'CORS_ORIGIN',
    ];
    const missing = required.filter((name) => !process.env[name]?.trim());
    if (missing.length > 0) {
      logger.error(`Missing required production environment variables: ${missing.join(', ')}`);
      process.exit(1);
    }
    if (process.env.JWT_ACCESS_SECRET!.length < 32 || process.env.JWT_REFRESH_SECRET!.length < 32 || process.env.COOKIE_SECRET!.length < 32) {
      logger.error('JWT_ACCESS_SECRET, JWT_REFRESH_SECRET, and COOKIE_SECRET must each be at least 32 characters.');
      process.exit(1);
    }
    if (process.env.CORS_ORIGIN!.split(',').some((origin) => origin.trim() === '*')) {
      logger.error('CORS_ORIGIN must list the trusted frontend origin(s) in production; wildcard CORS is disabled.');
      process.exit(1);
    }
  }
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // Trust reverse proxy headers (Nginx / AWS ALB) for req.ip & X-Forwarded-Proto
  app.set('trust proxy', 1);
  // Enable graceful shutdown hooks for ECS/Docker SIGTERM draining
  app.enableShutdownHooks();

  const configService = app.get(ConfigService);
  const port = configService.get<number>('port') || 4000;
  const corsOriginRaw = configService.get<string>('corsOrigin') || 'http://localhost:3000';
  const allowedOrigins = corsOriginRaw
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  const allowAllOrigins = allowedOrigins.includes('*');

  // 0. OWASP Security Headers via Helmet
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );

  // 1. Cookie Parser Middleware for Secure Refresh Tokens
  app.use(cookieParser(configService.get<string>('cookieSecret')));

  // 2. Flexible CORS Configuration (supports '*' reflection, comma-separated origins, or same-host)
  app.enableCors({
    origin: allowAllOrigins
      ? true
      : (origin, callback) => {
        if (!origin || allowedOrigins.includes(origin)) {
          callback(null, true);
        } else {
          callback(new Error(`CORS origin denied: ${origin}`), false);
        }
      },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  });

  // 3. Global Input Validation and Sanitization Pipe
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true, // Strips non-whitelisted payload properties
      forbidNonWhitelisted: true, // Throws 400 if malicious unexpected fields are injected
      transform: true, // Automatically transforms payloads to DTO instances
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  // 4. Swagger OpenAPI 3.0 Specification
  const config = new DocumentBuilder()
    .setTitle('ServiceOps ITSM Enterprise API')
    .setDescription(
      'ServiceOps RESTful API engine providing Identity, Ticketing, SLA Automation, Incident Swarming, and IT Asset CMDB services.',
    )
    .setVersion('1.0.0')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        name: 'Authorization',
        description: 'Enter your 15-minute JWT access token',
        in: 'header',
      },
      'bearer',
    )
    .addTag('Authentication', 'Dual-token authentication, rotation, and profile recovery')
    .addTag('User Management', 'Enterprise user lifecycle, role bindings, and account security')
    .build();

  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('docs', app, document, {
    swaggerOptions: {
      persistAuthorization: true,
    },
  });

  await app.listen(port, '0.0.0.0');
  logger.log(`🚀 ServiceOps Backend Engine is active on port: ${port}`);
  logger.log(`📚 OpenAPI Documentation available at: http://localhost:${port}/docs`);
}

bootstrap();

