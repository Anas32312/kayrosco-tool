/**
 * Seed one tenant, its owner user and the first 10 Albanian places. Safe to run twice.
 * Runs as the owner role because creating tenants is not an app-role job.
 *
 *   pnpm db:seed
 */
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { createDb } from './client.js';
import { loadRootEnv, requireEnv } from './env.js';
import { hashPassword } from './password.js';
import { places, tenants, users } from './schema.js';

interface SeedPlace {
  slug: string;
  names: { sq: string; en: string; it: string; de: string };
  type: 'city' | 'village';
  region: string;
  lat: number;
  lon: number;
}

/** Coordinates are town centres (WGS84), good enough to start; refine in the Places screen. */
export const SEED_PLACES: SeedPlace[] = [
  { slug: 'tirana', names: { sq: 'Tiranë', en: 'Tirana', it: 'Tirana', de: 'Tirana' }, type: 'city', region: 'Tiranë', lat: 41.3275, lon: 19.8187 },
  { slug: 'ksamil', names: { sq: 'Ksamil', en: 'Ksamil', it: 'Ksamil', de: 'Ksamil' }, type: 'village', region: 'Vlorë', lat: 39.7689, lon: 20.0003 },
  { slug: 'sarande', names: { sq: 'Sarandë', en: 'Sarandë', it: 'Saranda', de: 'Saranda' }, type: 'city', region: 'Vlorë', lat: 39.8756, lon: 20.0053 },
  { slug: 'berat', names: { sq: 'Berat', en: 'Berat', it: 'Berat', de: 'Berat' }, type: 'city', region: 'Berat', lat: 40.7058, lon: 19.9522 },
  { slug: 'gjirokaster', names: { sq: 'Gjirokastër', en: 'Gjirokastër', it: 'Argirocastro', de: 'Gjirokastra' }, type: 'city', region: 'Gjirokastër', lat: 40.0758, lon: 20.1389 },
  { slug: 'theth', names: { sq: 'Theth', en: 'Theth', it: 'Theth', de: 'Theth' }, type: 'village', region: 'Shkodër', lat: 42.3959, lon: 19.7745 },
  { slug: 'durres', names: { sq: 'Durrës', en: 'Durrës', it: 'Durazzo', de: 'Durrës' }, type: 'city', region: 'Durrës', lat: 41.3231, lon: 19.4414 },
  { slug: 'vlore', names: { sq: 'Vlorë', en: 'Vlorë', it: 'Valona', de: 'Vlora' }, type: 'city', region: 'Vlorë', lat: 40.4667, lon: 19.4833 },
  { slug: 'shkoder', names: { sq: 'Shkodër', en: 'Shkodër', it: 'Scutari', de: 'Shkodra' }, type: 'city', region: 'Shkodër', lat: 42.0683, lon: 19.5126 },
  { slug: 'himare', names: { sq: 'Himarë', en: 'Himarë', it: 'Himara', de: 'Himara' }, type: 'city', region: 'Vlorë', lat: 40.1017, lon: 19.7447 },
];

export interface SeedOptions {
  adminUrl: string;
  tenantName: string;
  tenantSlug: string;
  ownerEmail: string;
  ownerPassword: string;
}

export async function seed(options: SeedOptions): Promise<{ tenantId: string; ownerCreated: boolean }> {
  const { db, close } = createDb(options.adminUrl, { max: 1 });
  try {
    return await db.transaction(async (tx) => {
      const [tenant] = await tx
        .insert(tenants)
        .values({ name: options.tenantName, slug: options.tenantSlug })
        .onConflictDoUpdate({ target: tenants.slug, set: { name: options.tenantName } })
        .returning({ id: tenants.id });
      if (!tenant) throw new Error('seed: tenant upsert returned no row');

      // An existing owner keeps their password: reseeding must never reset credentials.
      const created = await tx
        .insert(users)
        .values({
          tenantId: tenant.id,
          email: options.ownerEmail,
          displayName: 'Owner',
          passwordHash: await hashPassword(options.ownerPassword),
          role: 'owner',
        })
        .onConflictDoNothing()
        .returning({ id: users.id });

      for (const p of SEED_PLACES) {
        await tx
          .insert(places)
          .values({
            tenantId: tenant.id,
            slug: p.slug,
            names: p.names,
            type: p.type,
            city: p.names.sq,
            region: p.region,
            geom: { x: p.lon, y: p.lat },
          })
          .onConflictDoUpdate({
            target: [places.tenantId, places.slug],
            set: { names: p.names, type: p.type, region: p.region, geom: sql`excluded.geom` },
          });
      }
      return { tenantId: tenant.id, ownerCreated: created.length > 0 };
    });
  } finally {
    await close();
  }
}

const isMain = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  loadRootEnv();
  seed({
    adminUrl: requireEnv('DATABASE_ADMIN_URL'),
    tenantName: process.env.SEED_TENANT_NAME ?? 'Albania Content Hub',
    tenantSlug: process.env.SEED_TENANT_SLUG ?? 'albania',
    ownerEmail: requireEnv('SEED_OWNER_EMAIL'),
    ownerPassword: requireEnv('SEED_OWNER_PASSWORD'),
  })
    .then((r) =>
      console.log(`Seeded tenant ${r.tenantId} with ${SEED_PLACES.length} places. Owner ${r.ownerCreated ? 'created' : 'already existed'}.`),
    )
    .catch((err: unknown) => {
      console.error(err);
      process.exit(1);
    });
}
