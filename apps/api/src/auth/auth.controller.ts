import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { z } from 'zod';
import { ZodPipe } from '../common/zod.pipe.js';
import { AuthService, type LoginResult } from './auth.service.js';
import { Authenticated, ClientIp, CurrentUser, Public, type AuthUser } from './decorators.js';

const LoginBody = z.object({
  email: z.email().max(320),
  password: z.string().min(1).max(1024),
});

@Controller('admin/auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Post('login')
  @HttpCode(200)
  login(@Body(new ZodPipe(LoginBody)) body: z.infer<typeof LoginBody>, @ClientIp() ip: string | undefined): Promise<LoginResult> {
    return this.auth.login(body.email, body.password, ip);
  }

  @Authenticated()
  @Get('me')
  me(@CurrentUser() user: AuthUser): AuthUser {
    return user;
  }
}
