import { describe, it, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import {
  parseActiveToken,
  serializeActiveRange,
  resolveActiveRange,
  activeRangeLabel,
  presetHint,
  formatActiveDay,
  type ActiveRange,
} from '../../frontend/src/lib/active-range.js';

// All fixed times use the LOCAL constructor so assertions hold in any TZ.
const NOW = new Date(2026, 11, 14, 15, 30); // Dec 14 2026 15:30 local

function inRange(r: { from: Date; to: Date }, t: Date): boolean {
  return t.getTime() >= r.from.getTime() && t.getTime() < r.to.getTime();
}

describe('parseActiveToken / serializeActiveRange', () => {
  it('parses each preset token and round-trips', () => {
    for (const token of ['today', 'yesterday', '7d', '30d']) {
      const r = parseActiveToken(token);
      assert.deepEqual(r, { kind: 'preset', preset: token });
      assert.equal(serializeActiveRange(r!), token);
    }
  });

  it('parses a custom range and round-trips', () => {
    const r = parseActiveToken('2026-11-01..2026-11-07');
    assert.deepEqual(r, { kind: 'custom', from: '2026-11-01', to: '2026-11-07' });
    assert.equal(serializeActiveRange(r!), '2026-11-01..2026-11-07');
  });

  it('accepts a single-day custom range', () => {
    const r = parseActiveToken('2026-11-01..2026-11-01');
    assert.deepEqual(r, { kind: 'custom', from: '2026-11-01', to: '2026-11-01' });
    assert.equal(serializeActiveRange(r!), '2026-11-01..2026-11-01');
  });

  it('accepts a leap day', () => {
    assert.ok(parseActiveToken('2028-02-29..2028-03-01'));
  });

  it('returns null for missing or empty tokens', () => {
    assert.equal(parseActiveToken(null), null);
    assert.equal(parseActiveToken(undefined), null);
    assert.equal(parseActiveToken(''), null);
  });

  it('returns null for garbage', () => {
    for (const t of ['week', 'Today', '7', '14d', 'all', '2026-11-01', '2026-11-01..', '..2026-11-07',
      '2026-11-01...2026-11-07', '2026-11-01..2026-11-07..2026-11-08', '2026-1-01..2026-11-07',
      '26-11-01..26-11-07', ' 2026-11-01..2026-11-07', 'abcd-ef-gh..2026-11-07']) {
      assert.equal(parseActiveToken(t), null, t);
    }
  });

  it('returns null for impossible calendar dates', () => {
    assert.equal(parseActiveToken('2026-02-30..2026-03-01'), null);
    assert.equal(parseActiveToken('2026-01-01..2026-02-29'), null); // 2026 is not a leap year
    assert.equal(parseActiveToken('2026-13-01..2026-13-02'), null);
    assert.equal(parseActiveToken('2026-00-10..2026-01-10'), null);
    assert.equal(parseActiveToken('2026-11-00..2026-11-07'), null);
    assert.equal(parseActiveToken('2026-11-01..2026-11-31'), null);
  });

  it('returns null for reversed ranges', () => {
    assert.equal(parseActiveToken('2026-11-07..2026-11-01'), null);
    assert.equal(parseActiveToken('2027-01-01..2026-12-31'), null);
  });
});

describe('resolveActiveRange', () => {
  const preset = (p: 'today' | 'yesterday' | '7d' | '30d'): ActiveRange => ({ kind: 'preset', preset: p });

  it('today = [today 00:00, tomorrow 00:00)', () => {
    const r = resolveActiveRange(preset('today'), NOW);
    assert.equal(r.from.getTime(), new Date(2026, 11, 14).getTime());
    assert.equal(r.to.getTime(), new Date(2026, 11, 15).getTime());
  });

  it('yesterday = [yesterday 00:00, today 00:00)', () => {
    const r = resolveActiveRange(preset('yesterday'), NOW);
    assert.equal(r.from.getTime(), new Date(2026, 11, 13).getTime());
    assert.equal(r.to.getTime(), new Date(2026, 11, 14).getTime());
  });

  it('7d = 7 local days ending today', () => {
    const r = resolveActiveRange(preset('7d'), NOW);
    assert.equal(r.from.getTime(), new Date(2026, 11, 8).getTime());
    assert.equal(r.to.getTime(), new Date(2026, 11, 15).getTime());
  });

  it('30d = 30 local days ending today', () => {
    const r = resolveActiveRange(preset('30d'), NOW);
    assert.equal(r.from.getTime(), new Date(2026, 10, 15).getTime());
    assert.equal(r.to.getTime(), new Date(2026, 11, 15).getTime());
  });

  it('presets crossing a month/year boundary use calendar math', () => {
    const jan2 = new Date(2027, 0, 2, 9, 0);
    const r7 = resolveActiveRange(preset('7d'), jan2);
    assert.equal(r7.from.getTime(), new Date(2026, 11, 27).getTime());
    assert.equal(r7.to.getTime(), new Date(2027, 0, 3).getTime());
    const ry = resolveActiveRange(preset('yesterday'), new Date(2027, 0, 1, 0, 5));
    assert.equal(ry.from.getTime(), new Date(2026, 11, 31).getTime());
    assert.equal(ry.to.getTime(), new Date(2027, 0, 1).getTime());
  });

  it('custom 2026-11-01..2026-11-07 = [Nov 1 00:00, Nov 8 00:00) local', () => {
    const r = resolveActiveRange(parseActiveToken('2026-11-01..2026-11-07')!, NOW);
    assert.equal(r.from.getTime(), new Date(2026, 10, 1).getTime());
    assert.equal(r.to.getTime(), new Date(2026, 10, 8).getTime());
    assert.ok(inRange(r, new Date(2026, 10, 7, 23, 59)), 'Nov 7 23:59 is inside');
    assert.ok(inRange(r, new Date(2026, 10, 1, 0, 0)), 'Nov 1 00:00 is inside');
    assert.ok(!inRange(r, new Date(2026, 10, 8, 0, 0)), 'Nov 8 00:00 is outside');
    assert.ok(!inRange(r, new Date(2026, 9, 31, 23, 59)), 'Oct 31 23:59 is outside');
  });

  it('single-day custom covers exactly that local day', () => {
    const r = resolveActiveRange(parseActiveToken('2026-11-01..2026-11-01')!, NOW);
    assert.equal(r.from.getTime(), new Date(2026, 10, 1).getTime());
    assert.equal(r.to.getTime(), new Date(2026, 10, 2).getTime());
  });

  it('defaults now to the current time', () => {
    const r = resolveActiveRange(preset('today'));
    assert.ok(inRange(r, new Date()));
  });
});

// CI runs in UTC, where local and UTC days coincide and DST never happens, so
// pin a zone to catch UTC getters or fixed 24h day arithmetic.
describe('local days in a DST zone (America/New_York)', () => {
  let originalTz: string | undefined;
  beforeEach(() => {
    originalTz = process.env.TZ;
    process.env.TZ = 'America/New_York';
  });
  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  const bounds = (r: ActiveRange, now?: Date) => {
    const { from, to } = resolveActiveRange(r, now);
    return [from.toISOString(), to.toISOString()];
  };
  const custom = (day: string): ActiveRange => ({ kind: 'custom', from: day, to: day });

  it('covers the 25h fall-back day and the 23h spring-forward day', () => {
    assert.deepEqual(bounds(custom('2026-11-01')), ['2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z']);
    assert.deepEqual(bounds(custom('2026-03-08')), ['2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z']);
  });

  it('resolves presets from the local day, across a DST change', () => {
    const now = new Date('2026-11-04T03:00:00.000Z'); // Nov 3, 10pm local
    assert.deepEqual(bounds({ kind: 'preset', preset: 'today' }, now), ['2026-11-03T05:00:00.000Z', '2026-11-04T05:00:00.000Z']);
    assert.deepEqual(bounds({ kind: 'preset', preset: '7d' }, now), ['2026-10-28T04:00:00.000Z', '2026-11-04T05:00:00.000Z']);
  });

  it('formats days in local time', () => {
    const now = new Date('2026-11-04T03:00:00.000Z');
    assert.equal(formatActiveDay('2026-11-04T01:00:00.000Z', now), 'today');
    assert.equal(formatActiveDay('2026-11-03T04:30:00.000Z', now), 'yesterday');
    assert.equal(presetHint('today', now), 'Nov 3');
  });
});

describe('activeRangeLabel', () => {
  it('labels presets', () => {
    assert.equal(activeRangeLabel({ kind: 'preset', preset: 'today' }, NOW), 'Today');
    assert.equal(activeRangeLabel({ kind: 'preset', preset: 'yesterday' }, NOW), 'Yesterday');
    assert.equal(activeRangeLabel({ kind: 'preset', preset: '7d' }, NOW), 'Last 7 days');
    assert.equal(activeRangeLabel({ kind: 'preset', preset: '30d' }, NOW), 'Last 30 days');
  });

  it('labels a custom range in the current year', () => {
    assert.equal(activeRangeLabel(parseActiveToken('2026-11-01..2026-11-07')!, NOW), 'Nov 1 – Nov 7');
  });

  it('labels a single-day custom range with just the day', () => {
    assert.equal(activeRangeLabel(parseActiveToken('2026-11-01..2026-11-01')!, NOW), 'Nov 1');
  });

  it('appends years when the range is outside the current year or spans years', () => {
    assert.equal(
      activeRangeLabel(parseActiveToken('2025-12-28..2026-01-03')!, NOW),
      'Dec 28, 2025 – Jan 3, 2026',
    );
    assert.equal(activeRangeLabel(parseActiveToken('2025-11-01..2025-11-07')!, NOW), 'Nov 1, 2025 – Nov 7, 2025');
    assert.equal(activeRangeLabel(parseActiveToken('2025-11-01..2025-11-01')!, NOW), 'Nov 1, 2025');
  });
});

describe('presetHint', () => {
  it('shows a single date for today / yesterday', () => {
    assert.equal(presetHint('today', NOW), 'Dec 14');
    assert.equal(presetHint('yesterday', NOW), 'Dec 13');
  });

  it('collapses the month when 7d stays within one month', () => {
    assert.equal(presetHint('7d', NOW), 'Dec 8 – 14');
  });

  it('shows both months when the range spans a month boundary', () => {
    assert.equal(presetHint('30d', NOW), 'Nov 15 – Dec 14');
    assert.equal(presetHint('7d', new Date(2026, 11, 3, 10, 0)), 'Nov 27 – Dec 3');
  });

  it('handles a year boundary', () => {
    assert.equal(presetHint('yesterday', new Date(2027, 0, 1, 8, 0)), 'Dec 31');
    assert.equal(presetHint('7d', new Date(2027, 0, 2, 8, 0)), 'Dec 27 – Jan 2');
  });
});

describe('formatActiveDay', () => {
  it('returns "today" for the same local day', () => {
    assert.equal(formatActiveDay(new Date(2026, 11, 14, 0, 0).toISOString(), NOW), 'today');
    assert.equal(formatActiveDay(new Date(2026, 11, 14, 23, 59).toISOString(), NOW), 'today');
  });

  it('returns "yesterday" for the previous local day', () => {
    assert.equal(formatActiveDay(new Date(2026, 11, 13, 16, 40).toISOString(), NOW), 'yesterday');
    assert.equal(formatActiveDay(new Date(2026, 11, 13, 0, 0).toISOString(), NOW), 'yesterday');
  });

  it('returns a short month + day for older days', () => {
    assert.equal(formatActiveDay(new Date(2026, 11, 11, 9, 5).toISOString(), NOW), 'Dec 11');
    assert.equal(formatActiveDay(new Date(2026, 11, 12, 23, 59).toISOString(), NOW), 'Dec 12');
    assert.equal(formatActiveDay(new Date(2026, 10, 15, 12, 0).toISOString(), NOW), 'Nov 15');
  });

  it('adds the year for days outside the current year', () => {
    assert.equal(formatActiveDay(new Date(2025, 11, 11, 9, 5).toISOString(), NOW), 'Dec 11, 2025');
  });

  it('handles yesterday across a year boundary', () => {
    assert.equal(formatActiveDay(new Date(2026, 11, 31, 22, 0).toISOString(), new Date(2027, 0, 1, 1, 0)), 'yesterday');
  });

  it('returns "" for an unparseable timestamp', () => {
    assert.equal(formatActiveDay('not a date', NOW), '');
    assert.equal(formatActiveDay('', NOW), '');
  });
});
