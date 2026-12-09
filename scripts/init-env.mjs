// Creates .env from .env.example with fresh random secrets. Refuses to overwrite an existing .env.
//   node scripts/init-env.mjs
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

if (existsSync('.env')) {
  console.error('.env already exists; leaving it alone.');
  process.exit(1);
}
const secret = (bytes) => randomBytes(bytes).toString('base64url');
const dbPass = secret(18);
const appPass = secret(18);
const s3Secret = secret(18);
const ownerPassword = secret(15);
const values = {
  POSTGRES_PASSWORD: dbPass,
  APP_DB_PASSWORD: appPass,
  S3_SECRET_KEY: s3Secret,
  JWT_SECRET: secret(48),
  BACKUP_PASSPHRASE: secret(32),
  SEED_OWNER_EMAIL: 'owner@hub.local',
  SEED_OWNER_PASSWORD: ownerPassword,
};
let text = readFileSync('.env.example', 'utf8');
for (const [k, v] of Object.entries(values)) {
  const line = new RegExp(`^${k}=.*$`, 'm');
  text = line.test(text) ? text.replace(line, `${k}=${v}`) : `${text.trimEnd()}\n${k}=${v}\n`;
}
// URLs for running the apps on the host (outside Docker) follow the new passwords.
text = text
  .replace(/^DATABASE_ADMIN_URL=.*$/m, `DATABASE_ADMIN_URL=postgres://hub:${dbPass}@127.0.0.1:5432/hub`)
  .replace(/^DATABASE_URL=.*$/m, `DATABASE_URL=postgres://hub_app:${appPass}@127.0.0.1:5432/hub`);
writeFileSync('.env', text, { mode: 0o600 });
console.log('Wrote .env with new random secrets (never commit it).');
console.log(`Panel sign-in: ${values.SEED_OWNER_EMAIL} / ${ownerPassword}`);
console.log('Next: docker compose up --build -d   then open http://localhost:3000');
