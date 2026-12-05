# 0001: TypeScript monorepo, NestJS, Drizzle, ES modules

Status: accepted for v1 (the architecture document lists "confirm TypeScript" as open; this
records the working choice so M1 could start. Reversing it after M2 would be expensive.)

## Decision

- pnpm workspaces + Turborepo; TypeScript strict in every package.
- NestJS for the API. NestJS 12 ships as ES modules only, so every package is
  `"type": "module"` and relative imports carry `.js` extensions.
- Drizzle ORM over Prisma: the schema is plain TypeScript, migrations are reviewable SQL,
  and it has column types for PostGIS geometry and pgvector, which this model needs.
- `pg` (node-postgres) as the driver.
- Vitest for tests; SWC compiles the API tests because Nest injection needs decorator
  metadata, which esbuild does not emit.
- zod validates request bodies and configuration.

## Consequences

- Workspace packages are consumed from `dist/`, so `pnpm build` runs before tests and
  typecheck (Turborepo orders this).
- The first migration was edited by hand after generation: it creates the `postgis` and
  `vector` extensions and gives `places.geom` SRID 4326, which drizzle-kit does not emit.
