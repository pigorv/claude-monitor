import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { replayTurns } from '../../src/analysis/cache-ttl.js';
import { parseTranscriptWithTitle } from '../../src/ingestion/jsonl-parser.js';
import {
  buildTokenSnapshots,
  computeAggregates,
  type TokenSnapshot,
} from '../../src/ingestion/token-tracker.js';
import { costBreakdown } from '../../src/shared/cost.js';
import type { CacheTtl } from '../../src/shared/types.js';

// Per MTok: cache read $0.50, 5m write $6.25, 1h write $10, default write $6.25.
const MODEL = 'claude-opus-4-8';
const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const iso = (ms: number): string => new Date(T0 + ms).toISOString();

interface TurnOpts {
  at: number;            // start, in ms after T0
  read: number;
  write: number;
  ttl?: CacheTtl | null; // null = write without a 5m/1h split
  compaction?: boolean;
}

function turn({ at, read, write, ttl = '1h', compaction = false }: TurnOpts): TokenSnapshot {
  return {
    started_at: iso(at),
    timestamp: iso(at + 2_000),
    input_tokens: 10,
    output_tokens: 100,
    cache_read_tokens: read,
    cache_write_tokens: write,
    cache_write_5m_tokens: ttl === '5m' ? write : 0,
    cache_write_1h_tokens: ttl === '1h' ? write : 0,
    context_pct: 0,
    is_compaction: compaction,
  };
}

function assertClose(actual: number | null, expected: number): void {
  assert.ok(actual !== null && Math.abs(actual - expected) < 1e-9, `${actual} ≠ ${expected}`);
}

const EDGES: Array<{ name: string; gap: number; zone: 'hit' | 'between' | 'both' }> = [
  { name: 'just under 5 min', gap: 5 * MIN - 1, zone: 'hit' },
  { name: 'exactly 5 min', gap: 5 * MIN, zone: 'hit' },
  { name: 'just over 5 min', gap: 5 * MIN + 1, zone: 'between' },
  { name: 'just under 1 h', gap: HOUR - 1, zone: 'between' },
  { name: 'exactly 1 h', gap: HOUR, zone: 'between' },
  { name: 'just over 1 h', gap: HOUR + 1, zone: 'both' },
];

// ── Simulating 5m on a 1h conversation ─────────────────────────────

describe('replayTurns: simulating 5m', () => {
  // Shared prefix 10K; the second turn reads 40K above it.
  const session = (gap: number): TokenSnapshot[] => [
    turn({ at: 0, read: 10_000, write: 40_000 }),
    turn({ at: gap, read: 50_000, write: 1_000 }),
  ];

  for (const { name, gap, zone } of EDGES) {
    it(`gap ${name}: ${zone}`, () => {
      const { parts, turns } = replayTurns(session(gap), '5m', MODEL);
      const moved = zone === 'between' ? 40_000 : 0;
      assert.deepEqual(parts, {
        freshInput: 20,
        cacheRead: 60_000 - moved,
        cacheWrite5m: 41_000 + moved,
        cacheWrite1h: 0,
        cacheWriteDefault: 0,
        output: 200,
      });
      assert.deepEqual(
        turns.map((t) => [t.marker, t.tokens_moved, t.gap_ms]),
        zone === 'hit' ? [] : [[zone === 'both' ? 'expired_both' : 'expired', moved, gap]],
      );
    });
  }

  it('describes an expired turn, including its repriced writes in the cost change', () => {
    const { turns } = replayTurns(session(10 * MIN), '5m', MODEL);
    const { cost_delta, ...rest } = turns[0];
    assert.deepEqual(rest, {
      started_at: iso(10 * MIN),
      ended_at: iso(10 * MIN + 2_000),
      prev_started_at: iso(0),
      gap_ms: 10 * MIN,
      marker: 'expired',
      simulated_cache_read: 10_000,
      tokens_moved: 40_000,
    });
    // 40K moved from $0.50 to $6.25, 1K written at $6.25 instead of $10.
    assertClose(cost_delta, 0.23 - 0.00375);
  });

  it('describes an expired_both turn: nothing moved, writes repriced', () => {
    const { turns } = replayTurns(session(2 * HOUR), '5m', MODEL);
    assert.equal(turns[0].simulated_cache_read, 50_000);
    assert.equal(turns[0].tokens_moved, 0);
    assertClose(turns[0].cost_delta, -0.00375);
  });

  for (const read of [9_000, 10_000]) {
    it(`never rewrites the shared prefix, and adds no marker (read ${read} of 10000)`, () => {
      const { parts, turns } = replayTurns(
        [turn({ at: 0, read: 10_000, write: 40_000 }), turn({ at: 10 * MIN, read, write: 41_000 })],
        '5m',
        MODEL,
      );
      assert.equal(parts.cacheRead, 10_000 + read);
      assert.equal(parts.cacheWrite5m, 81_000);
      assert.deepEqual(turns, []);
    });
  }
});

// ── Simulating 1h on a 5m conversation ─────────────────────────────

describe('replayTurns: simulating 1h', () => {
  // The second turn lost 40K of the 50K left in the cache and wrote 1K new.
  const session = (gap: number): TokenSnapshot[] => [
    turn({ at: 0, read: 10_000, write: 40_000, ttl: '5m' }),
    turn({ at: gap, read: 10_000, write: 41_000, ttl: '5m' }),
  ];

  for (const { name, gap, zone } of EDGES) {
    it(`gap ${name}: ${zone}`, () => {
      const { parts, turns } = replayTurns(session(gap), '1h', MODEL);
      const moved = zone === 'between' ? 40_000 : 0;
      assert.deepEqual(parts, {
        freshInput: 20,
        cacheRead: 20_000 + moved,
        cacheWrite5m: 0,
        cacheWrite1h: 81_000 - moved,
        cacheWriteDefault: 0,
        output: 200,
      });
      assert.deepEqual(
        turns.map((t) => [t.marker, t.tokens_moved, t.gap_ms]),
        zone === 'hit' ? [] : [[zone === 'both' ? 'expired_both' : 'kept', moved, gap]],
      );
    });
  }

  it('describes a kept turn, including its repriced writes in the cost change', () => {
    const { turns } = replayTurns(session(10 * MIN), '1h', MODEL);
    assert.equal(turns[0].simulated_cache_read, 50_000);
    // 40K moved from $6.25 to $0.50, 1K written at $10 instead of $6.25.
    assertClose(turns[0].cost_delta, -0.23 + 0.00375);
  });

  it('never keeps more than the turn wrote', () => {
    const { parts, turns } = replayTurns(
      [
        turn({ at: 0, read: 10_000, write: 40_000, ttl: '5m' }),
        turn({ at: 10 * MIN, read: 10_000, write: 30_000, ttl: '5m' }),
      ],
      '1h',
      MODEL,
    );
    assert.equal(turns[0].tokens_moved, 30_000);
    assert.equal(parts.cacheWrite1h, 40_000);
  });

  for (const read of [50_000, 60_000]) {
    it(`adds no marker when nothing was lost (read ${read} of 50000 cached)`, () => {
      const { parts, turns } = replayTurns(
        [
          turn({ at: 0, read: 10_000, write: 40_000, ttl: '5m' }),
          turn({ at: 10 * MIN, read, write: 1_000, ttl: '5m' }),
        ],
        '1h',
        MODEL,
      );
      assert.equal(parts.cacheRead, 10_000 + read);
      assert.equal(parts.cacheWrite1h, 41_000);
      assert.deepEqual(turns, []);
    });
  }

  it('compares with the previous turn as recorded, not as simulated', () => {
    const { turns } = replayTurns(
      [
        turn({ at: 0, read: 10_000, write: 40_000, ttl: '5m' }),
        turn({ at: 10 * MIN, read: 10_000, write: 41_000, ttl: '5m' }),
        turn({ at: 20 * MIN, read: 10_000, write: 42_000, ttl: '5m' }),
      ],
      '1h',
      MODEL,
    );
    assert.deepEqual(turns.map((t) => t.tokens_moved), [40_000, 41_000]);
  });
});

// ── Rules shared by both directions ────────────────────────────────

describe('replayTurns: both directions', () => {
  for (const gap of [10 * MIN, 2 * HOUR]) {
    it(`reprices but never marks a compaction turn (gap ${gap / MIN} min)`, () => {
      const turns = (ttl: CacheTtl): TokenSnapshot[] => [
        turn({ at: 0, read: 10_000, write: 90_000, ttl }),
        turn({ at: gap, read: 20_000, write: 5_000, ttl, compaction: true }),
      ];
      const on5m = replayTurns(turns('1h'), '5m', MODEL);
      assert.deepEqual(on5m.turns, []);
      assert.equal(on5m.parts.cacheRead, 30_000);
      assert.equal(on5m.parts.cacheWrite5m, 95_000);

      const on1h = replayTurns(turns('5m'), '1h', MODEL);
      assert.deepEqual(on1h.turns, []);
      assert.equal(on1h.parts.cacheRead, 30_000);
      assert.equal(on1h.parts.cacheWrite1h, 95_000);
    });
  }

  it('measures each gap from the previous turn, since every request resets the TTL', () => {
    const { turns } = replayTurns(
      [0, 4, 8, 12].map((m) => turn({ at: m * MIN, read: 10_000 + m * 1_000, write: 4_000 })),
      '5m',
      MODEL,
    );
    assert.deepEqual(turns, []);
  });

  it('measures the gap between first lines, not from the last line of the previous turn', () => {
    const slow = turn({ at: 0, read: 10_000, write: 40_000 });
    slow.timestamp = iso(4 * MIN);
    const { turns } = replayTurns([slow, turn({ at: 6 * MIN, read: 50_000, write: 1_000 })], '5m', MODEL);
    assert.equal(turns[0].marker, 'expired');
    assert.equal(turns[0].gap_ms, 6 * MIN);
  });

  it('prices a write without a 5m/1h split at the default rate in the actual cost', () => {
    const { turns } = replayTurns(
      [
        turn({ at: 0, read: 10_000, write: 40_000, ttl: null }),
        turn({ at: 2 * HOUR, read: 10_000, write: 40_000, ttl: null }),
      ],
      '1h',
      MODEL,
    );
    // 40K at $10 instead of the default $6.25.
    assertClose(turns[0].cost_delta, 0.15);
  });

  it('still replays without a known price, with null cost changes', () => {
    const session = [
      turn({ at: 0, read: 10_000, write: 40_000 }),
      turn({ at: 10 * MIN, read: 50_000, write: 1_000 }),
    ];
    for (const model of [null, 'mystery-model']) {
      const { parts, turns } = replayTurns(session, '5m', model);
      assert.equal(parts.cacheWrite5m, 81_000);
      assert.equal(turns[0].tokens_moved, 40_000);
      assert.equal(turns[0].cost_delta, null);
    }
  });

  it('leaves a conversation as billed on its own TTL, even if a miss followed a pause', () => {
    const missOn1h = replayTurns(
      [turn({ at: 0, read: 10_000, write: 40_000 }), turn({ at: 10 * MIN, read: 10_000, write: 41_000 })],
      '1h',
      MODEL,
    );
    assert.equal(missOn1h.parts.cacheRead, 20_000);
    assert.equal(missOn1h.parts.cacheWrite1h, 81_000);
    assert.deepEqual(missOn1h.turns, []);

    const hitOn5m = replayTurns(
      [
        turn({ at: 0, read: 10_000, write: 40_000, ttl: '5m' }),
        turn({ at: 5 * MIN + 1_000, read: 50_000, write: 1_000, ttl: '5m' }),
      ],
      '5m',
      MODEL,
    );
    assert.equal(hitOn5m.parts.cacheRead, 60_000);
    assert.equal(hitOn5m.parts.cacheWrite5m, 41_000);
    assert.deepEqual(hitOn5m.turns, []);
  });

  it('returns zero tokens and no turns for an empty conversation', () => {
    const { parts, turns } = replayTurns([], '5m', MODEL);
    assert.ok(Object.values(parts).every((n) => n === 0));
    assert.deepEqual(turns, []);
  });
});

// ── Real transcripts, all written with a 1h TTL ────────────────────

describe('replayTurns: main-conversation fixtures', () => {
  const fixtures = [
    {
      file: 'large/large-session.jsonl',
      actual: '8.2167',
      on5m: '7.4319',
      markers: [[7, 'expired', 63_703], [11, 'expired_both', 0]],
    },
    {
      file: 'subagent/9f5e3bfd-73b8-4421-9e78-e736180128b4.jsonl',
      actual: '0.8136',
      on5m: '0.6342',
      markers: [[2, 'expired_both', 0]],
    },
    {
      file: 'compaction/compaction-session.jsonl',
      actual: '5.8928',
      on5m: '4.3361',
      markers: [],
    },
  ];

  for (const { file, actual, on5m, markers } of fixtures) {
    it(`replays ${file}`, async () => {
      const { messages } = await parseTranscriptWithTitle(join(import.meta.dirname, '../fixtures', file));
      const model = messages.find((m) => m.type === 'assistant' && m.model)?.model ?? null;
      const snapshots = buildTokenSnapshots(messages, model);
      const totals = computeAggregates(snapshots);
      const billed = costBreakdown(model, {
        freshInput: totals.total_input_tokens_billed,
        cacheRead: totals.total_cache_read_tokens,
        cacheWrite5m: totals.total_cache_write_5m_tokens,
        cacheWrite1h: totals.total_cache_write_1h_tokens,
        output: totals.total_output_tokens,
      })?.total;
      assert.equal(billed?.toFixed(4), actual);

      const own = replayTurns(snapshots, '1h', model);
      assert.equal(costBreakdown(model, own.parts)?.total, billed);

      const other = replayTurns(snapshots, '5m', model);
      assert.equal(costBreakdown(model, other.parts)?.total.toFixed(4), on5m);
      assert.deepEqual(
        other.turns.map((t) => [
          snapshots.findIndex((s) => s.started_at === t.started_at),
          t.marker,
          t.tokens_moved,
        ]),
        markers,
      );
    });
  }
});
