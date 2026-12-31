import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import {
  resolveThreshold,
  estimateContextPct,
  buildTokenSnapshots,
  computeAggregates,
  countAssistantResponses,
  dedupeByMessageId,
} from '../../src/ingestion/token-tracker.js';
import { SONNET_1M_THRESHOLDS } from '../../src/shared/constants.js';
import type { TranscriptMessage } from '../../src/shared/types.js';

// ── Helper to create assistant messages with usage ─────────────────

function assistantMsg(opts: {
  timestamp: string;
  input_tokens: number;
  output_tokens: number;
  cache_read?: number;
  cache_write?: number;
  cache_write_5m?: number;
  cache_write_1h?: number;
  model?: string;
}): TranscriptMessage {
  return {
    uuid: `uuid-${opts.timestamp}`,
    parentUuid: null,
    type: 'assistant',
    timestamp: opts.timestamp,
    model: opts.model,
    content: [{ type: 'text', text: 'response' }],
    usage: {
      input_tokens: opts.input_tokens,
      output_tokens: opts.output_tokens,
      cache_read_input_tokens: opts.cache_read ?? 0,
      cache_creation_input_tokens: opts.cache_write ?? 0,
      cache_creation_5m_input_tokens: opts.cache_write_5m ?? 0,
      cache_creation_1h_input_tokens: opts.cache_write_1h ?? 0,
    },
  };
}

function userMsg(timestamp: string): TranscriptMessage {
  return {
    uuid: `uuid-user-${timestamp}`,
    parentUuid: null,
    type: 'user',
    timestamp,
    content: [{ type: 'text', text: 'hello' }],
  };
}

// ── resolveThreshold ───────────────────────────────────────────────

describe('resolveThreshold', () => {
  it('resolves opus from full model string', () => {
    const t = resolveThreshold('claude-opus-4-6');
    assert.equal(t.model, 'opus');
    assert.equal(t.maxTokens, 1_000_000);
  });

  it('resolves fable from model string', () => {
    const t = resolveThreshold('claude-fable-5');
    assert.equal(t.model, 'fable');
    assert.equal(t.maxTokens, 1_000_000);
  });

  it('resolves sonnet from model string', () => {
    const t = resolveThreshold('claude-sonnet-4-6');
    assert.equal(t.model, 'sonnet');
  });

  it('resolves haiku from model string', () => {
    const t = resolveThreshold('claude-haiku-4-5-20251001');
    assert.equal(t.model, 'haiku');
  });

  it('defaults to sonnet for unknown model', () => {
    const t = resolveThreshold('gpt-4o');
    assert.equal(t.model, 'sonnet');
  });

  it('defaults to sonnet for null/undefined', () => {
    assert.equal(resolveThreshold(null).model, 'sonnet');
    assert.equal(resolveThreshold(undefined).model, 'sonnet');
  });

  it('uses the 1M compaction profile for the [1m] sonnet variant', () => {
    const t = resolveThreshold('claude-sonnet-4-6[1m]');
    assert.equal(t.maxTokens, 1_000_000);
    assert.equal(t.autoCompactPct, 96.7);
    assert.equal(t.warningPct, 60.0);
    assert.equal(t.dangerPct, 70.0);
  });

  it('keeps the 200K compaction profile for the plain sonnet', () => {
    const t = resolveThreshold('claude-sonnet-4-6');
    assert.equal(t.autoCompactPct, 83.5);
  });

  it('uses the 1M compaction profile for the default-1M claude-sonnet-5 (Behavior #4)', () => {
    const t = resolveThreshold('claude-sonnet-5');
    assert.deepEqual(t, SONNET_1M_THRESHOLDS);
    assert.equal(t.model, 'sonnet');
    assert.equal(t.autoCompactPct, 96.7);
    assert.equal(t.warningPct, 60.0);
    assert.equal(t.dangerPct, 70.0);
    assert.equal(t.maxTokens, 1_000_000);
  });

  it('keeps the 200K family profile for the plain sonnet-4-6 (Behavior #7)', () => {
    const t = resolveThreshold('claude-sonnet-4-6');
    assert.equal(t.model, 'sonnet');
    assert.equal(t.maxTokens, 200_000);
  });
});

// ── estimateContextPct ─────────────────────────────────────────────

describe('estimateContextPct', () => {
  it('computes percentage of max tokens', () => {
    // sonnet has 200k max
    const pct = estimateContextPct(100_000, 'claude-sonnet-4-6');
    assert.equal(pct, 50);
  });

  it('returns 100 at max capacity', () => {
    const pct = estimateContextPct(200_000, 'claude-sonnet-4-6');
    assert.equal(pct, 100);
  });

  it('returns 0 for zero tokens', () => {
    assert.equal(estimateContextPct(0, 'opus'), 0);
  });

  it('computes against 1M for a [1m] model variant', () => {
    // base sonnet would be 50% at 100k; the [1m] variant is computed against 1M
    const pct = estimateContextPct(100_000, 'claude-sonnet-4-6[1m]');
    assert.equal(pct, 10);
  });
});

// ── buildTokenSnapshots ────────────────────────────────────────────

describe('buildTokenSnapshots', () => {
  it('builds snapshots from assistant messages only', () => {
    const messages: TranscriptMessage[] = [
      userMsg('2026-01-01T00:00:00Z'),
      assistantMsg({ timestamp: '2026-01-01T00:01:00Z', input_tokens: 1000, output_tokens: 200 }),
      userMsg('2026-01-01T00:02:00Z'),
      assistantMsg({ timestamp: '2026-01-01T00:03:00Z', input_tokens: 2000, output_tokens: 300 }),
    ];

    const snapshots = buildTokenSnapshots(messages);
    assert.equal(snapshots.length, 2);
    assert.equal(snapshots[0].input_tokens, 1000);
    assert.equal(snapshots[0].output_tokens, 200);
    assert.equal(snapshots[1].input_tokens, 2000);
    assert.equal(snapshots[1].output_tokens, 300);
  });

  it('skips messages without usage', () => {
    const messages: TranscriptMessage[] = [
      {
        uuid: 'a', parentUuid: null, type: 'assistant', timestamp: '2026-01-01T00:00:00Z',
        content: [{ type: 'text', text: 'hi' }],
        // no usage
      },
    ];
    const snapshots = buildTokenSnapshots(messages);
    assert.equal(snapshots.length, 0);
  });

  it('detects compaction from >30% input token drop', () => {
    const messages: TranscriptMessage[] = [
      assistantMsg({ timestamp: '2026-01-01T00:01:00Z', input_tokens: 100_000, output_tokens: 500 }),
      assistantMsg({ timestamp: '2026-01-01T00:02:00Z', input_tokens: 50_000, output_tokens: 200 }), // 50% drop
    ];

    const snapshots = buildTokenSnapshots(messages);
    assert.equal(snapshots[0].is_compaction, false);
    assert.equal(snapshots[1].is_compaction, true);
  });

  it('does not flag small drops as compaction', () => {
    const messages: TranscriptMessage[] = [
      assistantMsg({ timestamp: '2026-01-01T00:01:00Z', input_tokens: 100_000, output_tokens: 500 }),
      assistantMsg({ timestamp: '2026-01-01T00:02:00Z', input_tokens: 80_000, output_tokens: 200 }), // 20% drop
    ];

    const snapshots = buildTokenSnapshots(messages);
    assert.equal(snapshots[1].is_compaction, false);
  });

  it('computes context_pct using model', () => {
    const messages: TranscriptMessage[] = [
      assistantMsg({ timestamp: '2026-01-01T00:01:00Z', input_tokens: 150_000, output_tokens: 100 }),
    ];

    const snapshots = buildTokenSnapshots(messages, 'claude-sonnet-4-6');
    assert.equal(snapshots[0].context_pct, 75); // 150k / 200k
  });

  it('tracks cache tokens', () => {
    const messages: TranscriptMessage[] = [
      assistantMsg({ timestamp: '2026-01-01T00:01:00Z', input_tokens: 1000, output_tokens: 100, cache_read: 500, cache_write: 200 }),
    ];

    const snapshots = buildTokenSnapshots(messages);
    assert.equal(snapshots[0].cache_read_tokens, 500);
    assert.equal(snapshots[0].cache_write_tokens, 200);
  });

  it('takes started_at from the first line and timestamp from the last of a streamed message (Behavior #4)', () => {
    const line = (timestamp: string, output_tokens: number, messageId: string): TranscriptMessage => ({
      ...assistantMsg({ timestamp, input_tokens: 1000, output_tokens }),
      messageId,
    });
    const messages: TranscriptMessage[] = [
      // First line without usage (it still marks when the message started)
      { ...line('2026-01-01T00:00:00Z', 1, 'msg-1'), usage: undefined },
      line('2026-01-01T00:02:00Z', 10, 'msg-1'),
      userMsg('2026-01-01T00:03:00Z'),
      line('2026-01-01T00:04:37Z', 200, 'msg-1'),
      line('2026-01-01T00:05:00Z', 5, 'msg-2'),
      line('2026-01-01T00:05:10Z', 50, 'msg-2'),
    ];

    const snapshots = buildTokenSnapshots(messages);
    assert.deepEqual(
      snapshots.map((s) => [s.started_at, s.timestamp, s.output_tokens]),
      [
        ['2026-01-01T00:00:00Z', '2026-01-01T00:04:37Z', 200],
        ['2026-01-01T00:05:00Z', '2026-01-01T00:05:10Z', 50],
      ],
    );
  });

  it('takes requested_at from the last user line before the message', () => {
    const line = (timestamp: string, messageId: string): TranscriptMessage => ({
      ...assistantMsg({ timestamp, input_tokens: 1000, output_tokens: 10, model: 'claude-opus-4-8' }),
      messageId,
    });
    const snapshots = buildTokenSnapshots([
      userMsg('2026-01-01T00:00:00Z'),
      userMsg('2026-01-01T00:00:01Z'),
      line('2026-01-01T00:04:00Z', 'msg-1'),
      // Tool results between the lines of one message, the last one after it
      userMsg('2026-01-01T00:04:01Z'),
      line('2026-01-01T00:04:02Z', 'msg-1'),
      userMsg('2026-01-01T00:04:03Z'),
      line('2026-01-01T00:08:00Z', 'msg-2'),
      // No user line since msg-2 started, so its own first line is the best guess
      line('2026-01-01T00:09:00Z', 'msg-3'),
    ]);
    assert.deepEqual(
      snapshots.map((s) => [s.requested_at, s.started_at, s.model]),
      [
        ['2026-01-01T00:00:01Z', '2026-01-01T00:04:00Z', 'claude-opus-4-8'],
        ['2026-01-01T00:04:03Z', '2026-01-01T00:08:00Z', 'claude-opus-4-8'],
        ['2026-01-01T00:09:00Z', '2026-01-01T00:09:00Z', 'claude-opus-4-8'],
      ],
    );
  });

  it('uses the own timestamp for started_at when a message has no messageId (Behavior #4)', () => {
    const snapshots = buildTokenSnapshots([
      assistantMsg({ timestamp: '2026-01-01T00:00:00Z', input_tokens: 1000, output_tokens: 10 }),
      assistantMsg({ timestamp: '2026-01-01T00:01:00Z', input_tokens: 1100, output_tokens: 10 }),
    ]);
    assert.deepEqual(
      snapshots.map((s) => [s.started_at, s.timestamp]),
      [
        ['2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'],
        ['2026-01-01T00:01:00Z', '2026-01-01T00:01:00Z'],
      ],
    );
  });
});

// ── computeAggregates ──────────────────────────────────────────────

describe('computeAggregates', () => {
  it('returns zeros for empty snapshots', () => {
    const agg = computeAggregates([]);
    assert.equal(agg.total_input_tokens, 0);
    assert.equal(agg.total_output_tokens, 0);
    assert.equal(agg.compaction_count, 0);
    assert.equal(agg.total_input_tokens_billed, 0);
    assert.equal(agg.total_cache_write_5m_tokens, 0);
    assert.equal(agg.total_cache_write_1h_tokens, 0);
  });

  it('computes aggregates correctly', () => {
    const messages: TranscriptMessage[] = [
      assistantMsg({ timestamp: '2026-01-01T00:01:00Z', input_tokens: 1000, output_tokens: 200, cache_read: 500, cache_write: 100 }),
      assistantMsg({ timestamp: '2026-01-01T00:02:00Z', input_tokens: 2000, output_tokens: 300, cache_read: 800, cache_write: 50 }),
    ];

    const snapshots = buildTokenSnapshots(messages);
    const agg = computeAggregates(snapshots);

    assert.equal(agg.total_input_tokens, 2850); // max effective context (input + cache_read + cache_write)
    assert.equal(agg.total_output_tokens, 500); // 200 + 300, summed
    assert.equal(agg.total_cache_read_tokens, 1300); // 500 + 800
    assert.equal(agg.total_cache_write_tokens, 150); // 100 + 50
    assert.equal(agg.total_input_tokens_billed, 3000); // 1000 + 2000, summed fresh input
    assert.equal(agg.compaction_count, 0);
  });

  it('sums billed + 5m/1h cache-write aggregates', () => {
    const messages: TranscriptMessage[] = [
      assistantMsg({
        timestamp: '2026-01-01T00:01:00Z', input_tokens: 1000, output_tokens: 200,
        cache_read: 500, cache_write: 100, cache_write_5m: 70, cache_write_1h: 30,
      }),
      assistantMsg({
        timestamp: '2026-01-01T00:02:00Z', input_tokens: 2000, output_tokens: 300,
        cache_read: 800, cache_write: 50, cache_write_5m: 40, cache_write_1h: 10,
      }),
    ];

    const snapshots = buildTokenSnapshots(messages);
    assert.equal(snapshots[0].cache_write_5m_tokens, 70);
    assert.equal(snapshots[0].cache_write_1h_tokens, 30);

    const agg = computeAggregates(snapshots);
    assert.equal(agg.total_input_tokens_billed, 3000); // 1000 + 2000
    assert.equal(agg.total_cache_write_5m_tokens, 110); // 70 + 40
    assert.equal(agg.total_cache_write_1h_tokens, 40); // 30 + 10
    assert.equal(agg.total_input_tokens, 2850); // max effective context unchanged (2000+800+50)
    // 5m + 1h split must not exceed the combined cache-write total
    assert.ok(
      agg.total_cache_write_5m_tokens + agg.total_cache_write_1h_tokens <= agg.total_cache_write_tokens,
    );
  });

  it('counts compactions', () => {
    const messages: TranscriptMessage[] = [
      assistantMsg({ timestamp: '2026-01-01T00:01:00Z', input_tokens: 100_000, output_tokens: 500 }),
      assistantMsg({ timestamp: '2026-01-01T00:02:00Z', input_tokens: 40_000, output_tokens: 200 }), // compaction
      assistantMsg({ timestamp: '2026-01-01T00:03:00Z', input_tokens: 90_000, output_tokens: 300 }),
      assistantMsg({ timestamp: '2026-01-01T00:04:00Z', input_tokens: 30_000, output_tokens: 100 }), // compaction
    ];

    const snapshots = buildTokenSnapshots(messages);
    const agg = computeAggregates(snapshots);
    assert.equal(agg.compaction_count, 2);
  });

  it('tracks peak context pct', () => {
    const messages: TranscriptMessage[] = [
      assistantMsg({ timestamp: '2026-01-01T00:01:00Z', input_tokens: 150_000, output_tokens: 100 }),
      assistantMsg({ timestamp: '2026-01-01T00:02:00Z', input_tokens: 50_000, output_tokens: 100 }), // compaction
    ];

    const snapshots = buildTokenSnapshots(messages, 'claude-sonnet-4-6');
    const agg = computeAggregates(snapshots);
    assert.equal(agg.peak_context_pct, 75); // 150k / 200k
  });
});

// ── dedupeByMessageId ──────────────────────────────────────────────

describe('dedupeByMessageId', () => {
  // Minimal message; uuid is the stable identifier we assert survival/order on.
  function msg(uuid: string, messageId?: string): TranscriptMessage {
    return {
      uuid,
      parentUuid: null,
      type: 'assistant',
      timestamp: '2026-01-01T00:00:00.000Z',
      content: [],
      ...(messageId !== undefined ? { messageId } : {}),
    };
  }

  it('keeps the LAST line per messageId', () => {
    const messages = [
      msg('a1', 'm-1'),
      msg('a2', 'm-1'), // last for m-1
      msg('b1', 'm-2'),
      msg('b2', 'm-2'),
      msg('b3', 'm-2'), // last for m-2
    ];

    const kept = dedupeByMessageId(messages).map((m) => m.uuid);
    assert.deepEqual(kept, ['a2', 'b3']);
  });

  it('keeps every line that has no messageId', () => {
    const messages = [
      msg('n1'), // no id
      msg('n2'), // no id
      msg('n3'), // no id
    ];

    const kept = dedupeByMessageId(messages).map((m) => m.uuid);
    assert.deepEqual(kept, ['n1', 'n2', 'n3']);
  });

  it('preserves order when mixing deduped ids with no-id lines', () => {
    const messages = [
      msg('x1', 'm-1'),
      msg('n1'), // no id — kept
      msg('x2', 'm-1'), // last for m-1
      msg('n2'), // no id — kept
      msg('y1', 'm-2'),
      msg('y2', 'm-2'), // last for m-2
      msg('n3'), // no id — kept
    ];

    const kept = dedupeByMessageId(messages).map((m) => m.uuid);
    assert.deepEqual(kept, ['n1', 'x2', 'n2', 'y2', 'n3']);
  });
});

// ── countAssistantResponses ────────────────────────────────────────

describe('countAssistantResponses', () => {
  it('returns 0 when the model never answered', () => {
    assert.equal(countAssistantResponses([]), 0);
    assert.equal(countAssistantResponses([userMsg('2026-01-01T00:00:00Z')]), 0);
  });

  it('counts replies, not user messages or tool results', () => {
    const messages = [
      userMsg('2026-01-01T00:00:00Z'),
      assistantMsg({ timestamp: '2026-01-01T00:01:00Z', input_tokens: 100, output_tokens: 10 }),
      userMsg('2026-01-01T00:02:00Z'),
      assistantMsg({ timestamp: '2026-01-01T00:03:00Z', input_tokens: 200, output_tokens: 20 }),
      userMsg('2026-01-01T00:04:00Z'),
    ];
    assert.equal(countAssistantResponses(messages), 2);
  });

  it('counts a reply streamed over several lines once', () => {
    const line = (timestamp: string, messageId: string) => ({
      ...assistantMsg({ timestamp, input_tokens: 100, output_tokens: 10 }),
      messageId,
    });
    const messages = [
      line('2026-01-01T00:01:00Z', 'msg-a'),
      line('2026-01-01T00:01:01Z', 'msg-a'),
      line('2026-01-01T00:01:02Z', 'msg-a'),
      line('2026-01-01T00:02:00Z', 'msg-b'),
    ];
    assert.equal(countAssistantResponses(messages), 2);
  });

  it('skips zero-usage entries that Claude Code writes itself', () => {
    const messages = [
      assistantMsg({ timestamp: '2026-01-01T00:01:00Z', input_tokens: 100, output_tokens: 10 }),
      assistantMsg({ timestamp: '2026-01-01T00:02:00Z', input_tokens: 0, output_tokens: 0, model: '<synthetic>' }),
    ];
    assert.equal(countAssistantResponses(messages), 1);
  });

  it('counts a reply served entirely from cache, and one with no usage recorded', () => {
    const cached = assistantMsg({ timestamp: '2026-01-01T00:01:00Z', input_tokens: 0, output_tokens: 0, cache_read: 500 });
    const noUsage: TranscriptMessage = {
      ...assistantMsg({ timestamp: '2026-01-01T00:02:00Z', input_tokens: 0, output_tokens: 0 }),
      usage: undefined,
    };
    assert.equal(countAssistantResponses([cached, noUsage]), 2);
  });
});
