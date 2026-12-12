import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { RedisIoAdapter } from './redis-io.adapter';
import { setupApp } from './setup-app';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.set('trust proxy', 1);
  setupApp(app);
  const config = app.get(ConfigService);

  const redisUrl = config.get<string>('REDIS_URL');
  if (redisUrl) {
    const adapter = new RedisIoAdapter(app);
    await adapter.connect(redisUrl);
    app.useWebSocketAdapter(adapter);
  }

  const doc = new DocumentBuilder().setTitle('Chamberline API').setVersion('0.1.0').addBearerAuth().build();
  SwaggerModule.setup('api/docs', app, SwaggerModule.createDocument(app, doc));

  const port = Number(config.get('PORT') ?? 4000);
  await app.listen(port);
  Logger.log(`Chamberline API on http://localhost:${port}/api/v1 (docs at /api/docs)`, 'Bootstrap');
}

void bootstrap();
