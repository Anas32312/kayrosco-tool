import 'reflect-metadata';
import { loadRootEnv } from '@hub/db';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { APP_CONFIG, type AppConfig } from './config.js';

async function main(): Promise<void> {
  loadRootEnv();
  // Imported after the environment is loaded: the module graph reads configuration.
  const { AppModule } = await import('./app.module.js');
  const app = await NestFactory.create(AppModule, { bufferLogs: true });
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();
  const config = app.get<AppConfig>(APP_CONFIG);
  await app.listen(config.port);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
