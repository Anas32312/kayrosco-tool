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
import { APP_CONFIG, loadConfig, type AppConfig } from './config.js';
import { Database } from './db/database.js';
import { HealthController } from './health.controller.js';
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
  providers: [AuthService, LoginThrottle, { provide: APP_GUARD, useClass: AuthGuard }],
})
export class AuthModule {}

@Module({ controllers: [UsersController], providers: [UsersService] })
export class UsersModule {}

@Module({ controllers: [AuditController] })
export class AuditModule {}

@Module({
  imports: [
    PlatformModule,
    LoggerModule.forRootAsync({
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => ({
        pinoHttp: {
          level: config.logLevel,
          // Tokens and cookies never reach the logs.
          redact: ['req.headers.authorization', 'req.headers.cookie'],
        },
      }),
    }),
    AuthModule,
    UsersModule,
    AuditModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
