import { describe, expect, it } from 'vitest';
import { SecretBox, base32Decode, base32Encode, codeForStep, hashRecoveryCode, looksLikeRecoveryCode, newRecoveryCodes, newSecret, otpauthUrl, stepAt, verifyCode } from '../src/auth/totp.js';

/** RFC 6238 appendix B uses the ASCII secret "12345678901234567890" (SHA-1); its 8-digit values end in these 6 digits. */
const RFC_SECRET = base32Encode(Buffer.from('12345678901234567890'));

describe('TOTP', () => {
  it('matches the RFC 6238 test vectors', () => {
    expect(RFC_SECRET).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    const vectors: [number, string][] = [
      [59, '287082'],
      [1111111109, '081804'],
      [1111111111, '050471'],
      [1234567890, '005924'],
      [2000000000, '279037'],
      [20000000000, '353130'],
    ];
    for (const [seconds, code] of vectors) expect(codeForStep(RFC_SECRET, stepAt(seconds * 1000))).toBe(code);
  });

  it('base32 round-trips, ignoring spaces and case', () => {
    const secret = newSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Encode(base32Decode(secret.toLowerCase().replace(/(.{4})/g, '$1 ')))).toBe(secret);
    expect(() => base32Decode('not base32!')).toThrow();
  });

  it('accepts the current code and one step either side, nothing further', () => {
    const now = 1_800_000_000_000;
    const step = stepAt(now);
    expect(verifyCode(RFC_SECRET, codeForStep(RFC_SECRET, step), now, null)).toBe(step);
    expect(verifyCode(RFC_SECRET, codeForStep(RFC_SECRET, step - 1), now, null)).toBe(step - 1);
    expect(verifyCode(RFC_SECRET, codeForStep(RFC_SECRET, step + 1), now, null)).toBe(step + 1);
    expect(verifyCode(RFC_SECRET, codeForStep(RFC_SECRET, step - 2), now, null)).toBeNull();
    expect(verifyCode(RFC_SECRET, codeForStep(RFC_SECRET, step + 2), now, null)).toBeNull();
    expect(verifyCode(RFC_SECRET, ` ${codeForStep(RFC_SECRET, step).slice(0, 3)} ${codeForStep(RFC_SECRET, step).slice(3)} `, now, null)).toBe(step);
  });

  it('refuses a code that was already used, and anything that is not six digits', () => {
    const now = 1_800_000_000_000;
    const step = stepAt(now);
    const code = codeForStep(RFC_SECRET, step);
    expect(verifyCode(RFC_SECRET, code, now, step)).toBeNull();
    expect(verifyCode(RFC_SECRET, codeForStep(RFC_SECRET, step - 1), now, step)).toBeNull();
    expect(verifyCode(RFC_SECRET, codeForStep(RFC_SECRET, step + 1), now, step)).toBe(step + 1);
    for (const bad of ['', '12345', '1234567', 'abcdef', '12345a']) expect(verifyCode(RFC_SECRET, bad, now, null)).toBeNull();
  });

  it('builds the address an authenticator app opens', () => {
    const url = new URL(otpauthUrl('ABC', 'ana@example.al', 'Albania Content Hub'));
    expect(url.protocol).toBe('otpauth:');
    expect(decodeURIComponent(url.pathname)).toContain('Albania Content Hub:ana@example.al');
    expect(url.searchParams.get('secret')).toBe('ABC');
    expect(url.searchParams.get('issuer')).toBe('Albania Content Hub');
  });

  it('recovery codes are distinct, hashed, and tolerant of how they are typed', () => {
    const codes = newRecoveryCodes();
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[a-z2-7]{5}-[a-z2-7]{5}$/);
    expect(hashRecoveryCode(codes[0]!.toUpperCase().replace('-', ' '))).toBe(hashRecoveryCode(codes[0]!));
    expect(hashRecoveryCode(codes[0]!)).not.toContain(codes[0]!.slice(0, 5));
    expect(looksLikeRecoveryCode(codes[0]!)).toBe(true);
    expect(looksLikeRecoveryCode('123456')).toBe(false);
  });

  it('seals the secret so only the same key opens it, and notices tampering', () => {
    const box = new SecretBox('a'.repeat(48));
    const sealed = box.seal('JBSWY3DPEHPK3PXP');
    expect(sealed).not.toContain('JBSWY3DPEHPK3PXP');
    expect(box.seal('JBSWY3DPEHPK3PXP')).not.toBe(sealed);
    expect(box.open(sealed)).toBe('JBSWY3DPEHPK3PXP');
    expect(new SecretBox('b'.repeat(48)).open(sealed)).toBeNull();
    const parts = sealed.split('.');
    parts[2] = Buffer.from('tampered').toString('base64url');
    expect(box.open(parts.join('.'))).toBeNull();
    expect(box.open('plain-old-text')).toBeNull();
  });
});
