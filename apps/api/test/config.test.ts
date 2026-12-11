import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const base = { DATABASE_URL: 'postgres://u:p@h/db', JWT_SECRET: 'x'.repeat(32) };

describe('loadConfig', () => {
  it('applies defaults', () => {
    expect(loadConfig(base)).toMatchObject({ env: 'development', port: 4000, jwtTtl: '8h', logLevel: 'info' });
  });

  it('rejects a short JWT secret without echoing it', () => {
    expect(() => loadConfig({ ...base, JWT_SECRET: 'short-secret' })).toThrow(/JWT_SECRET/);
    expect(() => loadConfig({ ...base, JWT_SECRET: 'short-secret' })).not.toThrow(/short-secret/);
  });

  it('rejects a missing database URL', () => {
    expect(() => loadConfig({ JWT_SECRET: base.JWT_SECRET })).toThrow(/DATABASE_URL/);
  });

  it('refuses the development secret in production', () => {
    const env = { ...base, NODE_ENV: 'production', JWT_SECRET: 'dev-only-secret-change-me-dev-only-secret-change-me' };
    expect(() => loadConfig(env)).toThrow(/placeholder/);
  });

  it('refuses the development database password in production, and reads the trusted proxies', () => {
    const dev = { ...base, DATABASE_URL: 'postgres://hub_app:hub_app_dev_password@postgres:5432/hub' };
    expect(() => loadConfig({ ...dev, NODE_ENV: 'production' })).toThrow(/development password/);
    expect(loadConfig(dev).trustedProxies).toEqual([]);
    expect(loadConfig({ ...base, TRUSTED_PROXIES: 'loopback, 10.0.0.0/8 ,' }).trustedProxies).toEqual(['loopback', '10.0.0.0/8']);
  });
});
