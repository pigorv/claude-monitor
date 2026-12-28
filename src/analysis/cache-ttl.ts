import type { TokenSnapshot } from '../ingestion/token-tracker.js';
import { costBreakdown, type CostParts } from '../shared/cost.js';
import type {
  CacheTtl,
  CacheTtlComparison,
  CacheTtlMarker,
  CacheTtlTurn,
  CacheTtlUnavailableReason,
  CacheTtlVerdict,
} from '../shared/types.js';

const FIVE_MINUTES_MS = 5 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;

// A difference below either limit is too small to act on.
const MIN_DIFF_MICROS = 100_000; // $0.10
const MIN_DIFF_PCT = 5;

export interface CacheTtlInput {
  /** The main conversation's turns, from its transcript. */
  snapshots: TokenSnapshot[];
  /** The main conversation's model. */
  model: string | null;
  /** The main conversation's stored billed tokens. */
  billedParent: CostParts;
  /** Billed cost of the whole session, including sub-agents. */
  costTotal: number | null;
  /** Billed cost of the main conversation. */
  parentCost: number | null;
  /** Billed cost of the sub-agents. */
  agentsCost: number | null;
}

/**
 * Compare the session's billed cost with its cost had the main conversation
 * used the other cache TTL. Sub-agents stay as billed in both totals.
 */
export function compareCacheTtl(input: CacheTtlInput): CacheTtlComparison {
  const { snapshots, model, billedParent, costTotal, parentCost, agentsCost } = input;

  const used = emptyParts();
  for (const turn of snapshots) addParts(used, actualParts(turn));

  const { cacheWrite5m, cacheWrite1h, cacheWriteDefault } = used;
  if (cacheWrite5m + cacheWrite1h + cacheWriteDefault === 0) return unavailable('no_cache_writes');
  if (cacheWriteDefault > 0 || snapshots.some((s) => s.cache_split_inferred)) {
    return unavailable('ttl_unknown');
  }

  const actualTtl: CacheTtl = cacheWrite5m > cacheWrite1h ? '5m' : '1h';
  const mixed = cacheWrite5m > 0 && cacheWrite1h > 0;
  if (!sameTokens(used, billedParent)) {
    return { ...unavailable('totals_mismatch'), actual_ttl: actualTtl, mixed };
  }

  const replay = replayTurns(snapshots, actualTtl === '1h' ? '5m' : '1h', model);
  const comparison: CacheTtlComparison = {
    status: 'ok',
    actual_ttl: actualTtl,
    mixed,
    actual_cost: null,
    simulated_cost: null,
    agents_cost: null,
    diff: null,
    diff_pct: null,
    verdict: null,
    turns: replay.turns,
  };

  // Check the model's own price: with only a sub-agent priced, parentCost is 0
  // rather than null.
  const replayCost = costBreakdown(model, replay.parts)?.total;
  if (replayCost === undefined || costTotal === null || parentCost === null) return comparison;

  const actual = toMicros(costTotal);
  const diff = toMicros(replayCost) - toMicros(parentCost);
  return {
    ...comparison,
    actual_cost: costTotal,
    simulated_cost: (actual + diff) / 1e6,
    agents_cost: agentsCost,
    diff: diff / 1e6,
    diff_pct: (Math.abs(diff) * 100) / actual,
    verdict: verdictFor(diff, actual),
  };
}

/** A comparison that can't be made: no costs, no verdict, no turns. */
export function unavailable(reason: CacheTtlUnavailableReason): CacheTtlComparison {
  return {
    status: 'unavailable',
    reason,
    actual_ttl: null,
    mixed: false,
    actual_cost: null,
    simulated_cost: null,
    agents_cost: null,
    diff: null,
    diff_pct: null,
    verdict: null,
    turns: [],
  };
}

/**
 * Whole micro-dollars. Costs are already rounded to 6 decimals, so this only
 * removes float noise that could otherwise decide a verdict at its limit.
 */
function toMicros(cost: number): number {
  return Math.round(cost * 1e6);
}

/** Both arguments in micro-dollars. */
function verdictFor(diff: number, actual: number): CacheTtlVerdict {
  const size = Math.abs(diff);
  if (size < MIN_DIFF_MICROS || size * 100 < actual * MIN_DIFF_PCT) return 'no_difference';
  return diff < 0 ? 'switch' : 'keep';
}

function sameTokens(a: CostParts, b: CostParts): boolean {
  return a.freshInput === b.freshInput
    && a.cacheRead === b.cacheRead
    && a.cacheWrite5m === b.cacheWrite5m
    && a.cacheWrite1h === b.cacheWrite1h
    && (a.cacheWriteDefault ?? 0) === (b.cacheWriteDefault ?? 0)
    && a.output === b.output;
}

export interface CacheTtlReplay {
  /**
   * Token sums over all turns, with every cache write in the simulated TTL's
   * bucket. Price these in one costBreakdown call: adding per-turn costs would
   * accumulate its rounding.
   */
  parts: CostParts;
  /** Only the turns that get a marker, in order. */
  turns: CacheTtlTurn[];
}

/**
 * Replay a conversation as if every cache write had used `ttl`.
 *
 * A pause of exactly 5 min or 1 h still hits the cache, and every request
 * resets the TTL. Each model has its own cache, so a pause runs from the last
 * turn on the same model. The first turn, compaction turns and a model's first
 * turn (at the start or since a compaction) are only repriced: their cache
 * misses aren't caused by a pause.
 */
export function replayTurns(
  snapshots: TokenSnapshot[],
  ttl: CacheTtl,
  model: string | null,
): CacheTtlReplay {
  // The system prefix is shared across sessions, so it stays cached through a
  // pause. The first turn's reads show how large it is.
  const sharedPrefix = snapshots[0]?.cache_read_tokens ?? 0;
  const alreadyOnTtl = wroteOnlyWith(snapshots, ttl);

  const parts = emptyParts();
  const turns: CacheTtlTurn[] = [];
  const lastTurnByModel = new Map<string | null, TokenSnapshot>();

  for (const turn of snapshots) {
    // A compaction rewrites the conversation, so no model's cache matches it.
    if (turn.is_compaction) lastTurnByModel.clear();
    const prev = lastTurnByModel.get(turn.model);
    lastTurnByModel.set(turn.model, turn);
    const gapMs = prev ? Date.parse(turn.requested_at) - Date.parse(prev.started_at) : 0;

    let marker: CacheTtlMarker | null = null;
    let moved = 0;
    if (prev && gapMs > ONE_HOUR_MS && !(ttl === '5m' && readBackAll(prev, turn))) {
      marker = 'expired_both';
    } else if (prev && gapMs > FIVE_MINUTES_MS && !alreadyOnTtl) {
      moved = ttl === '5m'
        ? Math.max(0, turn.cache_read_tokens - sharedPrefix)
        : keptByOneHour(prev, turn);
      if (moved > 0) marker = ttl === '5m' ? 'expired' : 'kept';
    }

    const readDelta = ttl === '5m' ? -moved : moved;
    const simulated = simulatedParts(turn, ttl, readDelta);
    addParts(parts, simulated);

    if (prev && marker) {
      turns.push({
        started_at: turn.started_at,
        ended_at: turn.timestamp,
        prev_started_at: prev.started_at,
        gap_ms: gapMs,
        marker,
        simulated_cache_read: simulated.cacheRead,
        tokens_moved: moved,
        cost_delta: costDelta(model, actualParts(turn), simulated),
      });
    }
  }

  return { parts, turns };
}

/**
 * True when every cache write already used `ttl`. The recorded reads and writes
 * then show what that TTL really did, so a miss after a pause had another cause
 * and must not be simulated away.
 */
function wroteOnlyWith(snapshots: TokenSnapshot[], ttl: CacheTtl): boolean {
  let total = 0;
  let onTtl = 0;
  for (const s of snapshots) {
    total += s.cache_write_tokens;
    onTtl += ttl === '5m' ? s.cache_write_5m_tokens : s.cache_write_1h_tokens;
  }
  return total > 0 && onTtl === total;
}

/**
 * True when this turn read everything the previous turn had left in the cache.
 * The cache was still there then, even if the pause measures just over 1 h.
 */
function readBackAll(prev: TokenSnapshot, turn: TokenSnapshot): boolean {
  return turn.cache_read_tokens >= prev.cache_read_tokens + prev.cache_write_tokens;
}

/** Tokens this turn rewrote that the previous turn had left in the cache. */
function keptByOneHour(prev: TokenSnapshot, turn: TokenSnapshot): number {
  const lost = prev.cache_read_tokens + prev.cache_write_tokens - turn.cache_read_tokens;
  return Math.max(0, Math.min(turn.cache_write_tokens, lost));
}

function emptyParts(): Required<CostParts> {
  return {
    freshInput: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    cacheWriteDefault: 0,
    output: 0,
  };
}

function simulatedParts(turn: TokenSnapshot, ttl: CacheTtl, readDelta: number): Required<CostParts> {
  const write = turn.cache_write_tokens - readDelta;
  return {
    freshInput: turn.input_tokens,
    cacheRead: turn.cache_read_tokens + readDelta,
    cacheWrite5m: ttl === '5m' ? write : 0,
    cacheWrite1h: ttl === '1h' ? write : 0,
    cacheWriteDefault: 0,
    output: turn.output_tokens,
  };
}

function actualParts(turn: TokenSnapshot): Required<CostParts> {
  const split = turn.cache_write_5m_tokens + turn.cache_write_1h_tokens;
  return {
    freshInput: turn.input_tokens,
    cacheRead: turn.cache_read_tokens,
    cacheWrite5m: turn.cache_write_5m_tokens,
    cacheWrite1h: turn.cache_write_1h_tokens,
    cacheWriteDefault: Math.max(0, turn.cache_write_tokens - split),
    output: turn.output_tokens,
  };
}

function addParts(sum: Required<CostParts>, add: Required<CostParts>): void {
  sum.freshInput += add.freshInput;
  sum.cacheRead += add.cacheRead;
  sum.cacheWrite5m += add.cacheWrite5m;
  sum.cacheWrite1h += add.cacheWrite1h;
  sum.cacheWriteDefault += add.cacheWriteDefault;
  sum.output += add.output;
}

function costDelta(model: string | null, actual: CostParts, simulated: CostParts): number | null {
  const before = costBreakdown(model, actual);
  const after = costBreakdown(model, simulated);
  return before && after ? after.total - before.total : null;
}
