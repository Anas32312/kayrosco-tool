import 'reflect-metadata';
import { loadRootEnv } from '@hub/db';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Logger } from 'nestjs-pino';
import { APP_CONFIG, type AppConfig } from './config.js';
import { harden } from './harden.js';

async function main(): Promise<void> {
  loadRootEnv();
  // Imported after the environment is loaded: the module graph reads configuration.
  const { AppModule } = await import('./app.module.js');
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: true });
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();
  const config = app.get<AppConfig>(APP_CONFIG);
  harden(app, config);
  await app.listen(config.port);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
