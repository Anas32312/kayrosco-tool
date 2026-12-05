import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser, RequirePermission, type AuthUser } from '../auth/decorators.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { Database } from '../db/database.js';
import { AuditService } from './audit.service.js';

const AuditQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  /** Page backwards: pass the `at` of the last row you received. */
  before: z.coerce.date().optional(),
  entity: z.string().max(64).optional(),
  entityId: z.string().max(64).optional(),
  userId: z.uuid().optional(),
  action: z.string().max(64).optional(),
});

@Controller('admin/audit-log')
export class AuditController {
  constructor(
    private readonly database: Database,
    private readonly audit: AuditService,
  ) {}

  @RequirePermission('audit:read')
  @Get()
  async list(@CurrentUser() user: AuthUser, @Query(new ZodPipe(AuditQuerySchema)) query: z.infer<typeof AuditQuerySchema>) {
    const items = await this.database.withTenant(user.tenantId, (tx) => this.audit.list(tx, query));
    return { items };
  }
}
