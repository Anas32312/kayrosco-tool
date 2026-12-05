import { describe, expect, it } from 'vitest';
import { cn, compact, minutesText, money, percent, relativeTime, safeEmbedUrl, safeUrl } from '../lib/format';
import { SHORTCUTS, commandFor } from '../lib/shortcuts';

describe('format', () => {
  it('compact numbers', () => {
    expect([0, 999, 1000, 1234, 15234, 120000, 1_500_000, 2_300_000_000].map(compact)).toEqual(['0', '999', '1K', '1.2K', '15.2K', '120K', '1.5M', '2.3B']);
    expect(compact(null)).toBe('–');
  });
  it('money, percent, minutes', () => {
    expect(money(1250)).toBe('12.50');
    expect(money(0)).toBe('0.00');
    expect(money(null)).toBe('–');
    expect(percent(0.856)).toBe('86%');
    expect(percent(null)).toBe('–');
    expect([15, 90, 1440, 1500, 10080].map(minutesText)).toEqual(['15 min', '1 h 30 min', '1 d', '1 d 1 h', '7 d']);
  });
  it('relative time, past and future', () => {
    const now = Date.parse('2026-07-15T12:00:00Z');
    expect(relativeTime('2026-07-15T11:59:40Z', now)).toBe('under a minute ago');
    expect(relativeTime('2026-07-15T11:15:00Z', now)).toBe('45 min ago');
    expect(relativeTime('2026-07-15T06:00:00Z', now)).toBe('6 h ago');
    expect(relativeTime('2026-07-12T12:00:00Z', now)).toBe('3 d ago');
    expect(relativeTime('2026-07-15T16:00:00Z', now)).toBe('in 4 h');
    expect(relativeTime(null, now)).toBe('–');
  });
  it('cn joins what is truthy', () => {
    expect(cn('a', false, undefined, 'b', null)).toBe('a b');
  });
});

describe('links from collected content are untrusted', () => {
  it('only http and https links are used', () => {
    expect(safeUrl('https://www.youtube.com/watch?v=abc')).toBe('https://www.youtube.com/watch?v=abc');
    expect(safeUrl('http://example.al/a')).toBe('http://example.al/a');
    for (const bad of ['javascript:alert(1)', 'data:text/html,<script>1</script>', 'vbscript:x', ' JaVaScRiPt:alert(1)', 'not a url', '', null, undefined]) expect(safeUrl(bad)).toBeUndefined();
  });
  it('only the platforms’ own embed players go in an iframe', () => {
    expect(safeEmbedUrl('https://www.youtube.com/embed/abc123')).toBe('https://www.youtube.com/embed/abc123');
    expect(safeEmbedUrl('https://www.youtube-nocookie.com/embed/abc123')).toBeDefined();
    for (const bad of ['http://www.youtube.com/embed/abc', 'https://www.youtube.com/watch?v=abc', 'https://evil.example/embed/abc', 'https://www.youtube.com.evil.example/embed/abc', 'javascript:alert(1)', null]) expect(safeEmbedUrl(bad)).toBeUndefined();
  });
});

describe('review shortcuts', () => {
  it('map keys to commands, whatever the case', () => {
    expect(commandFor({ key: 'a' })).toBe('approve');
    expect(commandFor({ key: 'A' })).toBe('approve');
    expect(commandFor({ key: 'r' })).toBe('reject');
    expect(commandFor({ key: 'e' })).toBe('edit');
    expect(commandFor({ key: 'p' })).toBe('place');
    expect(commandFor({ key: 'm' })).toBe('merge');
    expect(commandFor({ key: 'j' })).toBe('next');
    expect(commandFor({ key: 'ArrowDown' })).toBe('next');
    expect(commandFor({ key: 'k' })).toBe('previous');
    expect(commandFor({ key: 'ArrowUp' })).toBe('previous');
    expect(commandFor({ key: '?' })).toBe('help');
    expect(commandFor({ key: 'x' })).toBeUndefined();
    expect(commandFor({ key: 'Enter' })).toBeUndefined();
  });
  it('do nothing while typing, with a modifier held, or with a dialog open', () => {
    for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT', 'input']) expect(commandFor({ key: 'a', target: { tagName } })).toBeUndefined();
    expect(commandFor({ key: 'a', target: { tagName: 'DIV', isContentEditable: true } })).toBeUndefined();
    expect(commandFor({ key: 'r', ctrlKey: true })).toBeUndefined();
    expect(commandFor({ key: 'r', metaKey: true })).toBeUndefined();
    expect(commandFor({ key: 'a', altKey: true })).toBeUndefined();
    expect(commandFor({ key: 'a' }, true)).toBeUndefined();
    expect(commandFor({ key: 'a', target: { tagName: 'BUTTON' } })).toBe('approve');
  });
  it('every shortcut has its own key', () => {
    expect(new Set(SHORTCUTS.map((s) => s.key)).size).toBe(SHORTCUTS.length);
  });
});
