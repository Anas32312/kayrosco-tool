import { describe, expect, it } from 'vitest';
import { DEFAULT_SCHEDULE, cityKey, dataTypeFor, intervalMinutes, nextRunAt, parseInterval, seasonAt, type TenantSettings } from '../src/index.js';

const JANUARY = new Date('2026-01-15T12:00:00Z');
const JULY = new Date('2026-07-15T12:00:00Z');
const H = 60;
const D = 24 * H;

describe('season', () => {
  it('June to September is high season, by the calendar in Albania', () => {
    expect(seasonAt(JULY)).toBe('highSeason');
    expect(seasonAt(JANUARY)).toBe('normal');
    expect(seasonAt(new Date('2026-06-01T00:00:00+02:00'))).toBe('highSeason');
    expect(seasonAt(new Date('2026-09-30T23:59:00+02:00'))).toBe('highSeason');
    expect(seasonAt(new Date('2026-10-01T00:00:00+02:00'))).toBe('normal');
    // 31 May 23:30 UTC is already 1 June in Tirana.
    expect(seasonAt(new Date('2026-05-31T23:30:00Z'))).toBe('highSeason');
    expect(seasonAt(new Date('2026-05-31T21:30:00Z'))).toBe('normal');
  });
});

describe('default frequencies match the architecture document', () => {
  it.each([
    ['trending', 6 * H, 3 * H],
    ['account_posts', D, 6 * H],
    ['engagement', 3 * D, D],
    ['reviews', 3 * D, D],
    ['place_facts', 7 * D, 7 * D],
    ['site', D, D],
  ] as const)('%s: every %i minutes, %i in high season', (dataType, normal, high) => {
    expect(DEFAULT_SCHEDULE[dataType]).toEqual({ normalMinutes: normal, highSeasonMinutes: high });
    expect(intervalMinutes({ dataType, at: JANUARY })).toBe(normal);
    expect(intervalMinutes({ dataType, at: JULY })).toBe(high);
  });
});

describe('dataTypeFor', () => {
  it('maps each kind of watch target to its schedule', () => {
    expect(dataTypeFor('hashtag', 'tiktok')).toBe('trending');
    expect(dataTypeFor('keyword', 'youtube')).toBe('trending');
    expect(dataTypeFor('account', 'instagram')).toBe('account_posts');
    expect(dataTypeFor('site', 'web')).toBe('site');
    expect(dataTypeFor('place', 'google_places')).toBe('place_facts');
    expect(dataTypeFor('keyword', 'google_places')).toBe('place_facts');
    expect(dataTypeFor('place', 'web')).toBe('reviews');
  });
});

describe('operator settings', () => {
  const settings: TenantSettings = {
    intervals: { trending: { normalMinutes: 12 * H } },
    cityWeights: { Sarandë: { highSeason: 2 }, Tirana: { normal: 1, highSeason: 1 }, Theth: { normal: 0.5 } },
  };

  it('an interval override replaces the default for that season only', () => {
    expect(intervalMinutes({ dataType: 'trending', at: JANUARY, settings })).toBe(12 * H);
    expect(intervalMinutes({ dataType: 'trending', at: JULY, settings })).toBe(3 * H);
  });

  it('a city weight of 2 in summer doubles the frequency there, and only in summer', () => {
    expect(intervalMinutes({ dataType: 'trending', at: JULY, settings, city: 'Sarandë' })).toBe(90);
    expect(intervalMinutes({ dataType: 'trending', at: JANUARY, settings, city: 'Sarandë' })).toBe(12 * H);
    expect(intervalMinutes({ dataType: 'trending', at: JULY, settings, city: 'Tirana' })).toBe(3 * H);
    expect(intervalMinutes({ dataType: 'site', at: JANUARY, settings, city: 'Theth' })).toBe(2 * D);
  });

  it('matches cities ignoring case and accents', () => {
    expect(cityKey('Sarandë')).toBe('sarande');
    expect(cityKey('  DURRËS ')).toBe('durres');
    expect(intervalMinutes({ dataType: 'trending', at: JULY, settings, city: 'sarande' })).toBe(90);
  });

  it("a target's own schedule wins over everything", () => {
    expect(intervalMinutes({ dataType: 'trending', at: JULY, settings, city: 'Sarandë', override: '45m' })).toBe(45);
    expect(intervalMinutes({ dataType: 'trending', at: JULY, override: 'nonsense' })).toBe(3 * H);
  });

  it('never goes below 15 minutes and ignores absurd weights and values', () => {
    expect(intervalMinutes({ dataType: 'trending', at: JULY, override: '1m' })).toBe(15);
    expect(intervalMinutes({ dataType: 'trending', at: JULY, settings: { cityWeights: { X: { highSeason: 1000 } } }, city: 'X' })).toBe(18);
    expect(intervalMinutes({ dataType: 'trending', at: JULY, settings: { cityWeights: { X: { highSeason: -3 } } }, city: 'X' })).toBe(3 * H);
    expect(intervalMinutes({ dataType: 'trending', at: JULY, settings: { intervals: { trending: { highSeasonMinutes: 0 } } } })).toBe(3 * H);
  });
});

describe('parseInterval', () => {
  it('reads minutes, hours and days', () => {
    expect(parseInterval('30m')).toBe(30);
    expect(parseInterval('6h')).toBe(360);
    expect(parseInterval(' 3D ')).toBe(3 * D);
  });
  it('rejects anything else', () => {
    for (const bad of ['', null, undefined, '6', 'h', '0h', '-2h', '1.5h', '*/5 * * * *', '6 hours']) expect(parseInterval(bad)).toBeNull();
  });
});

describe('nextRunAt', () => {
  const from = new Date('2026-07-15T12:00:00Z');
  it('adds the interval plus up to 10% jitter, never less than the interval', () => {
    expect(nextRunAt(from, 180, 0).getTime() - from.getTime()).toBe(180 * 60_000);
    expect(nextRunAt(from, 180, 1).getTime() - from.getTime()).toBe(198 * 60_000);
    expect(nextRunAt(from, 180, 0.5).getTime() - from.getTime()).toBe(189 * 60_000);
    expect(nextRunAt(from, 180, 7).getTime() - from.getTime()).toBe(198 * 60_000);
  });
});
