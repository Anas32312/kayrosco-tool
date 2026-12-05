import { places } from '@hub/db';
import { Controller, Get } from '@nestjs/common';
import { asc, eq } from '@hub/db';
import { CurrentUser, RequirePermission, type AuthUser } from '../auth/decorators.js';
import { Database } from '../db/database.js';

/** The place catalogue, read-only here: the panel's forms need it for their place pickers. */
@Controller('admin/places')
export class PlacesController {
  constructor(private readonly database: Database) {}

  @RequirePermission('content:read')
  @Get()
  async list(@CurrentUser() actor: AuthUser) {
    const rows = await this.database.withTenant(actor.tenantId, (tx) =>
      tx
        .select({ id: places.id, slug: places.slug, names: places.names, type: places.type, city: places.city, region: places.region })
        .from(places)
        .where(eq(places.active, true))
        .orderBy(asc(places.slug)),
    );
    return { items: rows.map((p) => ({ ...p, name: p.names.en ?? p.names.sq ?? p.slug })) };
  }
}
