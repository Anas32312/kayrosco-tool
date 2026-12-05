import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from '../src/password.js';

describe('password hashing', () => {
  it('verifies the right password and rejects a wrong one', async () => {
    const hash = await hashPassword('Sarandë-2026-sunset');
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('Sarandë-2026-sunset', hash)).toBe(true);
    expect(await verifyPassword('sarandë-2026-sunset', hash)).toBe(false);
  });

  it('salts: the same password hashes differently each time', async () => {
    expect(await hashPassword('same')).not.toBe(await hashPassword('same'));
  });

  it('rejects malformed stored values instead of throwing', async () => {
    for (const bad of ['', 'plaintext', 'scrypt$0$8$1$abc$def', 'bcrypt$1$2$3$4$5', 'scrypt$x$8$1$abc$def']) {
      expect(await verifyPassword('anything', bad)).toBe(false);
    }
  });
});
