/**
 * The one system timezone (America/Los_Angeles): offsets, local days and
 * day bounds across daylight-saving switches.
 */
import { describe, it, expect } from 'vitest';
import { tzOffsetAt, localDay, localDayKey, localMidnight, localDayBounds, STORE_TZ } from '../src/lib/store-tz';
import { parseTzOffsetMinutes, localCalendarDateUTC } from '../src/services/daily-pl.service';

const LA = 'America/Los_Angeles';
const cal = (s: string) => new Date(`${s}T00:00:00Z`);

describe('STORE_TZ', () => {
  it('defaults to Los Angeles', () => expect(STORE_TZ).toBe(LA));
});

describe('tzOffsetAt', () => {
  it('Los Angeles is UTC−8 in winter and UTC−7 in summer', () => {
    expect(tzOffsetAt(LA, new Date('2026-01-15T12:00:00Z'))).toBe(480);
    expect(tzOffsetAt(LA, new Date('2026-07-15T12:00:00Z'))).toBe(420);
  });
  it('switches at 02:00 local on the DST days', () => {
    expect(tzOffsetAt(LA, new Date('2026-03-08T09:59:00Z'))).toBe(480); // 01:59 PST
    expect(tzOffsetAt(LA, new Date('2026-03-08T10:00:00Z'))).toBe(420); // 03:00 PDT
    expect(tzOffsetAt(LA, new Date('2026-11-01T08:59:00Z'))).toBe(420); // 01:59 PDT
    expect(tzOffsetAt(LA, new Date('2026-11-01T09:00:00Z'))).toBe(480); // 01:00 PST
  });
  it('keeps the fixed-offset forms', () => {
    expect(tzOffsetAt('Etc/GMT+6')).toBe(360);
    expect(tzOffsetAt('Etc/GMT-7')).toBe(-420);
    expect(tzOffsetAt('GMT-7')).toBe(420);
    expect(tzOffsetAt('UTC+7')).toBe(-420);
    expect(tzOffsetAt('480')).toBe(480);
    expect(tzOffsetAt(300)).toBe(300);
    expect(tzOffsetAt('Asia/Ho_Chi_Minh')).toBe(-420);
    expect(tzOffsetAt('')).toBe(0);
    expect(tzOffsetAt('Not/AZone')).toBe(0);
    expect(tzOffsetAt('UTC')).toBe(0);
  });
  it('parseTzOffsetMinutes now understands IANA names', () => {
    expect([420, 480]).toContain(parseTzOffsetMinutes(LA));
  });
});

describe('local days', () => {
  it('an instant belongs to its Los Angeles calendar day', () => {
    expect(localDayKey(new Date('2026-12-12T07:59:00Z'), LA)).toBe('2026-12-11'); // 23:59 PST
    expect(localDayKey(new Date('2026-12-12T08:00:00Z'), LA)).toBe('2026-12-12'); // 00:00 PST
    expect(localDayKey(new Date('2026-07-01T06:59:00Z'), LA)).toBe('2026-06-30'); // 23:59 PDT
    expect(localDayKey(new Date('2026-07-01T07:00:00Z'), LA)).toBe('2026-07-01');
    expect(localDay(new Date('2026-12-12T08:00:00Z'), LA).toISOString()).toBe('2026-12-12T00:00:00.000Z');
  });

  it('localCalendarDateUTC accepts a zone name or a fixed offset', () => {
    const at = new Date('2026-12-12T07:00:00Z');
    expect(localCalendarDateUTC(at, LA).toISOString().slice(0, 10)).toBe('2026-12-11');
    expect(localCalendarDateUTC(at, 360).toISOString().slice(0, 10)).toBe('2026-12-12'); // 01:00 GMT-6
  });
});

describe('day bounds', () => {
  it('a winter day is 24 h from PST midnight', () => {
    const b = localDayBounds(cal('2026-12-11'), LA);
    expect(b.start.toISOString()).toBe('2026-12-11T08:00:00.000Z');
    expect(b.end.toISOString()).toBe('2026-12-12T08:00:00.000Z');
  });
  it('a summer day is 24 h from PDT midnight', () => {
    const b = localDayBounds(cal('2026-07-04'), LA);
    expect(b.start.toISOString()).toBe('2026-07-04T07:00:00.000Z');
    expect(b.end.toISOString()).toBe('2026-07-05T07:00:00.000Z');
  });
  it('the spring-forward day is 23 h, the fall-back day 25 h', () => {
    const spring = localDayBounds(cal('2026-03-08'), LA);
    expect(spring.start.toISOString()).toBe('2026-03-08T08:00:00.000Z');
    expect(spring.end.toISOString()).toBe('2026-03-09T07:00:00.000Z');
    expect((spring.end.getTime() - spring.start.getTime()) / 3600_000).toBe(23);
    const fall = localDayBounds(cal('2026-11-01'), LA);
    expect((fall.end.getTime() - fall.start.getTime()) / 3600_000).toBe(25);
  });
  it('consecutive days tile without gaps', () => {
    for (const d of ['2026-03-07', '2026-03-08', '2026-10-31', '2026-11-01']) {
      const a = localDayBounds(cal(d), LA);
      const next = new Date(cal(d).getTime() + 86_400_000);
      expect(localMidnight(next, LA).getTime()).toBe(a.end.getTime());
    }
  });
});
