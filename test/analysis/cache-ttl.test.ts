import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { compareCacheTtl, replayTurns, unavailable } from '../../src/analysis/cache-ttl.js';
import { parseTranscriptWithTitle } from '../../src/ingestion/jsonl-parser.js';
import {
  buildTokenSnapshots,
  computeAggregates,
  type TokenSnapshot,
} from '../../src/ingestion/token-tracker.js';
import { costBreakdown, sessionCostUsd, type CostParts } from '../../src/shared/cost.js';
import type { CacheTtl, CacheTtlComparison } from '../../src/shared/types.js';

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
  model?: string;
}

function turn({ at, read, write, ttl = '1h', compaction = false, model = MODEL }: TurnOpts): TokenSnapshot {
  return {
    requested_at: iso(at),
    started_at: iso(at),
    timestamp: iso(at + 2_000),
    model,
    input_tokens: 10,
    output_tokens: 100,
    cache_read_tokens: read,
    cache_write_tokens: write,
    cache_write_5m_tokens: ttl === '5m' ? write : 0,
    cache_write_1h_tokens: ttl === '1h' ? write : 0,
    cache_split_inferred: false,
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
  // The cache is gone after the pause: the second turn reads little more than the prefix.
  const missed = (gap: number): TokenSnapshot[] => [
    turn({ at: 0, read: 10_000, write: 40_000 }),
    turn({ at: gap, read: 10_100, write: 40_900 }),
  ];

  for (const { name, gap, zone } of EDGES) {
    it(`gap ${name}: ${zone}`, () => {
      const { parts, turns } = replayTurns((zone === 'both' ? missed : session)(gap), '5m', MODEL);
      const moved = zone === 'between' ? 40_000 : 0;
      assert.deepEqual(parts, {
        freshInput: 20,
        cacheRead: (zone === 'both' ? 20_100 : 60_000) - moved,
        cacheWrite5m: (zone === 'both' ? 80_900 : 41_000) + moved,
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
    const { turns } = replayTurns(missed(2 * HOUR), '5m', MODEL);
    assert.equal(turns[0].simulated_cache_read, 10_100);
    assert.equal(turns[0].tokens_moved, 0);
    // 40.9K written at $6.25 instead of $10.
    assertClose(turns[0].cost_delta, -0.153375);
  });

  it('expires a cache that was read back in full, even if the pause measures over 1 h', () => {
    const { parts, turns } = replayTurns(session(HOUR + MIN), '5m', MODEL);
    assert.deepEqual(turns.map((t) => [t.marker, t.tokens_moved]), [['expired', 40_000]]);
    assert.equal(parts.cacheRead, 20_000);
    assert.equal(parts.cacheWrite5m, 81_000);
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

  it("ends the gap at the turn's request, not at its slow first line", () => {
    const slow = turn({ at: 8 * MIN, read: 50_000, write: 1_000 });
    slow.requested_at = iso(4 * MIN);
    const { turns } = replayTurns([turn({ at: 0, read: 10_000, write: 40_000 }), slow], '5m', MODEL);
    assert.deepEqual(turns, []);
  });

  it('does not blame a pause for the miss of a model switch', () => {
    const { parts, turns } = replayTurns(
      [
        turn({ at: 0, read: 10_000, write: 90_000, ttl: '5m' }),
        turn({ at: 10 * MIN, read: 0, write: 101_000, ttl: '5m', model: 'claude-sonnet-4-6' }),
      ],
      '1h',
      MODEL,
    );
    assert.deepEqual(turns, []);
    assert.equal(parts.cacheRead, 10_000);
    assert.equal(parts.cacheWrite1h, 191_000);
  });

  it('measures the pause from the last turn on the same model', () => {
    const { turns } = replayTurns(
      [
        turn({ at: 0, read: 10_000, write: 40_000, ttl: '5m' }),
        turn({ at: 8 * MIN, read: 0, write: 51_000, ttl: '5m', model: 'claude-sonnet-4-6' }),
        turn({ at: 10 * MIN, read: 10_000, write: 42_000, ttl: '5m' }),
      ],
      '1h',
      MODEL,
    );
    assert.deepEqual(
      turns.map((t) => [t.prev_started_at, t.gap_ms, t.marker, t.tokens_moved]),
      [[iso(0), 10 * MIN, 'kept', 40_000]],
    );
  });

  it('forgets the other models at a compaction', () => {
    const { turns } = replayTurns(
      [
        turn({ at: 0, read: 10_000, write: 90_000, ttl: '5m' }),
        turn({ at: MIN, read: 0, write: 20_000, ttl: '5m', model: 'claude-sonnet-4-6', compaction: true }),
        turn({ at: 10 * MIN, read: 10_000, write: 12_000, ttl: '5m' }),
      ],
      '1h',
      MODEL,
    );
    assert.deepEqual(turns, []);
  });

  it('starts the gap at the first line of the previous turn, not at its last', () => {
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

// ── Whole-session comparison ───────────────────────────────────────

/** The main conversation's tokens as import stores them. */
function billed(snapshots: TokenSnapshot[]): Required<CostParts> {
  const t = computeAggregates(snapshots);
  const split = t.total_cache_write_5m_tokens + t.total_cache_write_1h_tokens;
  return {
    freshInput: t.total_input_tokens_billed,
    cacheRead: t.total_cache_read_tokens,
    cacheWrite5m: t.total_cache_write_5m_tokens,
    cacheWrite1h: t.total_cache_write_1h_tokens,
    cacheWriteDefault: t.total_cache_write_tokens - split,
    output: t.total_output_tokens,
  };
}

/** Compare a session billed `costTotal`, or just its main conversation's cost. */
function compare(snapshots: TokenSnapshot[], costTotal?: number): CacheTtlComparison {
  const billedParent = billed(snapshots);
  const parentCost = costBreakdown(MODEL, billedParent)!.total;
  const total = costTotal ?? parentCost;
  return compareCacheTtl({
    snapshots,
    model: MODEL,
    billedParent,
    costTotal: total,
    parentCost,
    agentsCost: total - parentCost,
  });
}

describe('compareCacheTtl: unavailable', () => {
  const written = [turn({ at: 0, read: 10_000, write: 40_000 })];

  it('no_cache_writes when no turn wrote to the cache', () => {
    assert.deepEqual(compare([turn({ at: 0, read: 10_000, write: 0 })]), unavailable('no_cache_writes'));
  });

  it('ttl_unknown when no write has a 5m/1h split', () => {
    assert.deepEqual(compare([turn({ at: 0, read: 0, write: 40_000, ttl: null })]), unavailable('ttl_unknown'));
  });

  it('ttl_unknown when only one write lacks the split', () => {
    const snapshots = [...written, turn({ at: MIN, read: 50_000, write: 1, ttl: null })];
    assert.deepEqual(compare(snapshots), unavailable('ttl_unknown'));
  });

  it('ttl_unknown when the parser had to assume the split', async () => {
    const fixture = join(import.meta.dirname, '../fixtures/happy/sample-session.jsonl');
    const snapshots = buildTokenSnapshots((await parseTranscriptWithTitle(fixture)).messages, MODEL);
    assert.ok(snapshots.some((s) => s.cache_write_5m_tokens > 0));
    assert.deepEqual(compare(snapshots), unavailable('ttl_unknown'));
  });

  it('ttl_unknown when one write has only a partial split', () => {
    const partial = turn({ at: MIN, read: 50_000, write: 1_000 });
    partial.cache_write_1h_tokens = 999;
    assert.deepEqual(compare([...written, partial]), unavailable('ttl_unknown'));
  });

  const types: Array<keyof CostParts> = [
    'freshInput', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h', 'cacheWriteDefault', 'output',
  ];
  for (const type of types) {
    it(`totals_mismatch when ${type} is one token off, keeping the known TTL`, () => {
      const billedParent = billed(written);
      billedParent[type] += 1;
      assert.deepEqual(
        compareCacheTtl({
          snapshots: written, model: MODEL, billedParent, costTotal: 1, parentCost: 1, agentsCost: 0,
        }),
        { ...unavailable('totals_mismatch'), actual_ttl: '1h' },
      );
    });
  }

  it('totals_mismatch still reports a mixed conversation', () => {
    const snapshots = [...written, turn({ at: MIN, read: 50_000, write: 1_000, ttl: '5m' })];
    const result = compareCacheTtl({
      snapshots, model: MODEL, billedParent: billed(written), costTotal: 1, parentCost: 1, agentsCost: 0,
    });
    assert.deepEqual(result, { ...unavailable('totals_mismatch'), actual_ttl: '1h', mixed: true });
  });

  it('treats a missing unsplit bucket as 0', () => {
    const { cacheWriteDefault: _, ...billedParent } = billed(written);
    const result = compareCacheTtl({
      snapshots: written, model: MODEL, billedParent, costTotal: 1, parentCost: 1, agentsCost: 0,
    });
    assert.equal(result.status, 'ok');
  });
});

describe('compareCacheTtl: actual TTL', () => {
  const cases: Array<{ name: string; w5m: number; w1h: number; ttl: CacheTtl; mixed: boolean }> = [
    { name: 'only 5m', w5m: 40_000, w1h: 0, ttl: '5m', mixed: false },
    { name: 'only 1h', w5m: 0, w1h: 40_000, ttl: '1h', mixed: false },
    { name: 'mostly 5m', w5m: 40_001, w1h: 40_000, ttl: '5m', mixed: true },
    { name: 'mostly 1h', w5m: 40_000, w1h: 40_001, ttl: '1h', mixed: true },
    { name: 'a tie', w5m: 40_000, w1h: 40_000, ttl: '1h', mixed: true },
  ];
  for (const { name, w5m, w1h, ttl, mixed } of cases) {
    it(`${name}: ${ttl}${mixed ? ', mixed' : ''}, simulating the other`, () => {
      const snapshots = [
        turn({ at: 0, read: 0, write: w5m, ttl: '5m' }),
        turn({ at: MIN, read: w5m, write: w1h, ttl: '1h' }),
      ];
      const result = compare(snapshots);
      assert.equal(result.status, 'ok');
      assert.equal(result.reason, undefined);
      assert.equal(result.actual_ttl, ttl);
      assert.equal(result.mixed, mixed);
      const other = replayTurns(snapshots, ttl === '1h' ? '5m' : '1h', MODEL);
      assert.equal(result.simulated_cost, costBreakdown(MODEL, other.parts)?.total);
    });
  }
});

describe('compareCacheTtl: mixed TTLs across a pause', () => {
  it('expires the reads of a mostly-1h conversation on 5m', () => {
    const result = compare([
      turn({ at: 0, read: 10_000, write: 40_000 }),
      turn({ at: MIN, read: 50_000, write: 10_000, ttl: '5m' }),
      turn({ at: 11 * MIN, read: 50_000, write: 11_000 }),
    ]);
    assert.equal(result.actual_ttl, '1h');
    assert.equal(result.mixed, true);
    assert.deepEqual(result.turns.map((t) => [t.marker, t.tokens_moved]), [['expired', 40_000]]);
    // 40K moved from $0.50 to $6.25, 51K written at $6.25 instead of $10.
    assert.equal(result.diff, 0.03875);
  });
});

describe('compareCacheTtl: session totals', () => {
  it('leaves a 5m sub-agent as billed when a 1h parent is simulated on 5m', () => {
    const snapshots = [
      turn({ at: 0, read: 10_000, write: 40_000 }),
      turn({ at: 10 * MIN, read: 50_000, write: 1_000 }),
    ];
    const billedParent = billed(snapshots);
    const agent = {
      model: 'claude-haiku-4-5',
      freshInput: 500, cacheRead: 200_000, cacheWrite5m: 80_000, cacheWrite1h: 0, output: 3_000,
    };
    const parentCost = costBreakdown(MODEL, billedParent)!.total;
    const agentsCost = costBreakdown(agent.model, agent)!.total;
    const result = compareCacheTtl({
      snapshots,
      model: MODEL,
      billedParent,
      costTotal: sessionCostUsd(MODEL, billedParent, [agent]),
      parentCost,
      agentsCost,
    });

    const { parts, turns } = replayTurns(snapshots, '5m', MODEL);
    assert.equal(result.agents_cost, agentsCost);
    assertClose(result.actual_cost! - parentCost, agentsCost);
    assertClose(result.simulated_cost! - costBreakdown(MODEL, parts)!.total, agentsCost);
    // 40K moved from $0.50 to $6.25, 41K written at $6.25 instead of $10.
    assert.equal(result.diff, 0.07625);
    assert.deepEqual(result.turns, turns);
    assert.equal(result.turns.length, 1);
  });
});

describe('compareCacheTtl: verdict', () => {
  // One 1h write, no pause: 5m saves $3.75 per MTok written.
  const oneWrite = (write: number): TokenSnapshot[] => [turn({ at: 0, read: 0, write })];

  // One pause moves 40K, 88K is written in total: 5m saves exactly $0.10.
  const saves10Cents = (lastWrite = 48_000): TokenSnapshot[] => [
    turn({ at: 0, read: 10_000, write: 40_000 }),
    turn({ at: 10 * MIN, read: 50_000, write: lastWrite }),
  ];

  // Two pauses move 40K each, 96K is written in total: 5m costs exactly $0.10 more.
  const adds10Cents = (lastWrite = 56_000): TokenSnapshot[] => [
    turn({ at: 0, read: 10_000, write: 40_000 }),
    turn({ at: 10 * MIN, read: 50_000, write: 0 }),
    turn({ at: 20 * MIN, read: 50_000, write: lastWrite }),
  ];

  const cases: Array<{
    name: string;
    snapshots: TokenSnapshot[];
    costTotal?: number;
    diff: number;
    verdict: CacheTtlComparison['verdict'];
  }> = [
    { name: 'exactly $0.10 cheaper', snapshots: saves10Cents(), diff: -0.1, verdict: 'switch' },
    { name: 'just under $0.10 cheaper', snapshots: saves10Cents(47_999), diff: -0.099996, verdict: 'no_difference' },
    { name: 'exactly $0.10 dearer', snapshots: adds10Cents(), diff: 0.1, verdict: 'keep' },
    { name: 'just under $0.10 dearer', snapshots: adds10Cents(56_001), diff: 0.099996, verdict: 'no_difference' },
    { name: 'exactly 5% cheaper', snapshots: oneWrite(40_000), costTotal: 3, diff: -0.15, verdict: 'switch' },
    { name: 'just under 5% cheaper', snapshots: oneWrite(40_000), costTotal: 3.000001, diff: -0.15, verdict: 'no_difference' },
    { name: 'exactly 5% dearer', snapshots: adds10Cents(), costTotal: 2, diff: 0.1, verdict: 'keep' },
    { name: 'just under 5% dearer', snapshots: adds10Cents(), costTotal: 2.000001, diff: 0.1, verdict: 'no_difference' },
  ];
  for (const { name, snapshots, costTotal, diff, verdict } of cases) {
    it(`${name}: ${verdict}`, () => {
      const result = compare(snapshots, costTotal);
      assert.equal(result.diff, diff);
      assert.equal(result.verdict, verdict);
      assertClose(result.simulated_cost! - result.actual_cost!, diff);
    });
  }

  it('takes the % from the whole session, not the main conversation', () => {
    const alone = compare(oneWrite(40_000));
    assert.ok(alone.diff_pct! > 30);
    assert.equal(alone.verdict, 'switch');

    const withAgents = compare(oneWrite(40_000), 10);
    assert.equal(withAgents.diff_pct, 1.5);
    assert.equal(withAgents.verdict, 'no_difference');
  });

  it('returns the % unrounded', () => {
    assertClose(compare(oneWrite(40_000), 7).diff_pct, 15 / 7);
  });
});

describe('compareCacheTtl: no known price', () => {
  const snapshots = [
    turn({ at: 0, read: 10_000, write: 40_000 }),
    turn({ at: 10 * MIN, read: 50_000, write: 1_000 }),
  ];
  const costs = [
    { name: 'nothing priced', costTotal: null, parentCost: null, agentsCost: null },
    { name: 'only a sub-agent priced', costTotal: 2, parentCost: 0, agentsCost: 2 },
  ];
  for (const { name, ...input } of costs) {
    it(`${name}: affected turns, but no costs or verdict`, () => {
      const { turns, ...rest } = compareCacheTtl({
        snapshots, model: 'mystery-model', billedParent: billed(snapshots), ...input,
      });
      assert.deepEqual(rest, {
        status: 'ok',
        actual_ttl: '1h',
        mixed: false,
        actual_cost: null,
        simulated_cost: null,
        agents_cost: null,
        diff: null,
        diff_pct: null,
        verdict: null,
      });
      assert.deepEqual(turns.map((t) => [t.marker, t.tokens_moved, t.cost_delta]), [['expired', 40_000, null]]);
    });
  }
});
