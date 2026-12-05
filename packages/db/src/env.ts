import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Load the nearest .env above `from` into process.env (real environment variables win).
 * Does nothing when there is no .env, which is the normal case in CI and production.
 */
export function loadRootEnv(from: string = process.cwd()): string | undefined {
  let dir = from;
  for (;;) {
    const candidate = join(dir, '.env');
    if (existsSync(candidate)) {
      process.loadEnvFile(candidate);
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name} (see .env.example)`);
  return value;
}
