import { ROLES } from '@hub/core';
import { Body, Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { z } from 'zod';
import { ClientIp, CurrentUser, RequirePermission, type AuthUser } from '../auth/decorators.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { UsersService } from './users.service.js';

const Password = z.string().min(12, 'Password must be at least 12 characters').max(1024);
const DisplayName = z.string().trim().min(1).max(120);

const CreateUserBody = z.object({
  email: z.email().max(320),
  displayName: DisplayName,
  role: z.enum(ROLES),
  password: Password,
});

const UpdateUserBody = z
  .object({
    displayName: DisplayName.optional(),
    role: z.enum(ROLES).optional(),
    active: z.boolean().optional(),
    password: Password.optional(),
    /** true switches the user's two-factor sign-in off (lost phone). They can set it up again. */
    resetTwoFactor: z.literal(true).optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to change' });

@Controller('admin/users')
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @RequirePermission('users:read')
  @Get()
  async list(@CurrentUser() actor: AuthUser) {
    return { items: await this.users.list(actor) };
  }

  @RequirePermission('users:manage')
  @Post()
  create(
    @CurrentUser() actor: AuthUser,
    @Body(new ZodPipe(CreateUserBody)) body: z.infer<typeof CreateUserBody>,
    @ClientIp() ip: string | undefined,
  ) {
    return this.users.create(actor, body, ip);
  }

  @RequirePermission('users:manage')
  @Patch(':id')
  update(
    @CurrentUser() actor: AuthUser,
    @Param('id', new ZodPipe(z.uuid())) id: string,
    @Body(new ZodPipe(UpdateUserBody)) body: z.infer<typeof UpdateUserBody>,
    @ClientIp() ip: string | undefined,
  ) {
    return this.users.update(actor, id, body, ip);
  }
}
