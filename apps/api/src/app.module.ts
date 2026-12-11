import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { LoggerModule } from 'nestjs-pino';
import { AuditController } from './audit/audit.controller.js';
import { AuditService } from './audit/audit.service.js';
import { AuthController } from './auth/auth.controller.js';
import { AuthGuard } from './auth/auth.guard.js';
import { AuthService } from './auth/auth.service.js';
import { LoginThrottle } from './auth/login-throttle.js';
import { TwoFactorService } from './auth/two-factor.service.js';
import { APP_CONFIG, loadConfig, type AppConfig } from './config.js';
import { Database } from './db/database.js';
import { HealthController } from './health.controller.js';
import { DashboardController } from './dashboard/dashboard.controller.js';
import { PlacesController } from './places/places.controller.js';
import { BullRunQueue, RunQueue } from './queue/run-queue.js';
import { ReviewController } from './review/review.controller.js';
import { ReviewService } from './review/review.service.js';
import { SourcesController } from './sources/sources.controller.js';
import { SourcesService } from './sources/sources.service.js';
import { TargetsController } from './targets/targets.controller.js';
import { TargetsService } from './targets/targets.service.js';
import { IntegrationsController } from './integrations/integrations.controller.js';
import { IntegrationsService } from './integrations/integrations.service.js';
import { TakedownsController } from './takedowns/takedowns.controller.js';
import { TakedownsService } from './takedowns/takedowns.service.js';
import { ApiKeyGuard } from './v1/api-key.guard.js';
import { QueryEmbedder, WorkerQueryEmbedder } from './v1/query-embedder.js';
import { RateCounter, RedisRateCounter } from './v1/rate-counter.js';
import { V1Controller, V1DocsController } from './v1/v1.controller.js';
import { V1Service } from './v1/v1.service.js';
import { UsersController } from './users/users.controller.js';
import { UsersService } from './users/users.service.js';

/** Shared infrastructure every feature module may inject: config, database, audit trail. */
@Global()
@Module({
  providers: [{ provide: APP_CONFIG, useFactory: () => loadConfig() }, Database, AuditService],
  exports: [APP_CONFIG, Database, AuditService],
})
export class PlatformModule {}

@Module({
  imports: [
    JwtModule.registerAsync({
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => ({
        secret: config.jwtSecret,
        signOptions: { algorithm: 'HS256', expiresIn: config.jwtTtl as `${number}h` },
        verifyOptions: { algorithms: ['HS256'] },
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService, TwoFactorService, LoginThrottle, { provide: APP_GUARD, useClass: AuthGuard }],
})
export class AuthModule {}

@Module({ controllers: [UsersController], providers: [UsersService] })
export class UsersModule {}

@Module({ controllers: [AuditController] })
export class AuditModule {}

/** What the panel's collection screens use: targets, sources and "Run now". */
@Module({
  controllers: [TargetsController, SourcesController],
  providers: [TargetsService, SourcesService, { provide: RunQueue, useClass: BullRunQueue }],
})
export class CollectionModule {}

/** Review queue, place list and dashboard. */
@Module({ controllers: [ReviewController, PlacesController, DashboardController], providers: [ReviewService] })
export class ContentModule {}

/** Takedowns, API keys, webhooks and alert channels. */
@Module({ controllers: [TakedownsController, IntegrationsController], providers: [TakedownsService, IntegrationsService] })
export class GovernanceModule {}

/** The public, API-key protected content API. */
@Module({ controllers: [V1Controller, V1DocsController], providers: [V1Service, ApiKeyGuard, { provide: RateCounter, useClass: RedisRateCounter }, { provide: QueryEmbedder, useClass: WorkerQueryEmbedder }] })
export class V1Module {}

@Module({
  imports: [
    PlatformModule,
    LoggerModule.forRootAsync({
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => ({
        pinoHttp: {
          level: config.logLevel,
          // Tokens and cookies never reach the logs.
          redact: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-api-key"]', 'req.headers["x-hub-signature"]'],
        },
      }),
    }),
    AuthModule,
    UsersModule,
    AuditModule,
    CollectionModule,
    ContentModule,
    GovernanceModule,
    V1Module,
  ],
  controllers: [HealthController],
})
export class AppModule {}
