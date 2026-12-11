import { Body, Controller, Get, HttpCode, Patch, Post } from '@nestjs/common';
import { z } from 'zod';
import { ZodPipe } from '../common/zod.pipe.js';
import { AuthService, type LoginResult } from './auth.service.js';
import { TwoFactorService } from './two-factor.service.js';
import { TWO_FACTOR_RULES } from '@hub/core';
import { AllowedDuringTwoFactorSetup, Authenticated, ClientIp, CurrentUser, Public, RequirePermission, type AuthUser } from './decorators.js';

const SecurityBody = z.object({ requireTwoFactor: z.enum(TWO_FACTOR_RULES) }).strict();

const LoginBody = z.object({
  email: z.email().max(320),
  password: z.string().min(1).max(1024),
  /** Six digits from the authenticator app, or a recovery code. Only for users with two-factor on. */
  code: z.string().trim().min(6).max(20).optional(),
});
const Password = z.string().min(1).max(1024);
const Code = z.string().trim().min(6).max(20);
const SetupBody = z.object({ password: Password }).strict();
const CodeBody = z.object({ code: Code }).strict();
const DisableBody = z.object({ password: Password, code: Code }).strict();

@Controller('admin/auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly twoFactor: TwoFactorService,
  ) {}

  @Public()
  @Post('login')
  @HttpCode(200)
  login(@Body(new ZodPipe(LoginBody)) body: z.infer<typeof LoginBody>, @ClientIp() ip: string | undefined): Promise<LoginResult> {
    return this.auth.login(body.email, body.password, ip, body.code);
  }

  @Authenticated()
  @AllowedDuringTwoFactorSetup()
  @Get('me')
  me(@CurrentUser() user: AuthUser): AuthUser {
    return user;
  }

  // ------------------------------------------------------------------ who must use two-factor

  @RequirePermission('users:read')
  @Get('security')
  security(@CurrentUser() user: AuthUser) {
    return this.twoFactor.policy(user);
  }

  /** Owners only: it can lock every colleague out of everything but their account page. */
  @RequirePermission('users:manage')
  @Patch('security')
  setSecurity(@CurrentUser() user: AuthUser, @Body(new ZodPipe(SecurityBody)) body: z.infer<typeof SecurityBody>, @ClientIp() ip: string | undefined) {
    return this.twoFactor.setPolicy(user, body.requireTwoFactor, ip);
  }

  // ------------------------------------------------------------------ two-factor sign-in

  @Authenticated()
  @AllowedDuringTwoFactorSetup()
  @Get('2fa')
  twoFactorStatus(@CurrentUser() user: AuthUser) {
    return this.twoFactor.status(user);
  }

  @Authenticated()
  @AllowedDuringTwoFactorSetup()
  @Post('2fa/setup')
  @HttpCode(200)
  twoFactorSetup(@CurrentUser() user: AuthUser, @Body(new ZodPipe(SetupBody)) body: z.infer<typeof SetupBody>) {
    return this.twoFactor.setup(user, body.password);
  }

  @Authenticated()
  @AllowedDuringTwoFactorSetup()
  @Post('2fa/enable')
  @HttpCode(200)
  twoFactorEnable(@CurrentUser() user: AuthUser, @Body(new ZodPipe(CodeBody)) body: z.infer<typeof CodeBody>, @ClientIp() ip: string | undefined) {
    return this.twoFactor.enable(user, body.code, ip);
  }

  @Authenticated()
  @Post('2fa/disable')
  @HttpCode(200)
  twoFactorDisable(@CurrentUser() user: AuthUser, @Body(new ZodPipe(DisableBody)) body: z.infer<typeof DisableBody>, @ClientIp() ip: string | undefined) {
    return this.twoFactor.disable(user, body.password, body.code, ip);
  }

  @Authenticated()
  @Post('2fa/recovery-codes')
  @HttpCode(200)
  twoFactorRecoveryCodes(@CurrentUser() user: AuthUser, @Body(new ZodPipe(CodeBody)) body: z.infer<typeof CodeBody>, @ClientIp() ip: string | undefined) {
    return this.twoFactor.regenerateRecoveryCodes(user, body.code, ip);
  }
}
