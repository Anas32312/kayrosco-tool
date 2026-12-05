import { defineConfig } from 'drizzle-kit';

// Used only by `pnpm db:generate` to write SQL into ./migrations. It needs no database.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema.ts',
  out: './migrations',
});
