import type { TokenSnapshot } from '../ingestion/token-tracker.js';
import { costBreakdown, type CostParts } from '../shared/cost.js';
import type { CacheTtl, CacheTtlMarker, CacheTtlTurn } from '../shared/types.js';

const FIVE_MINUTES_MS = 5 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;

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
 * resets the TTL. Compaction turns and the first turn are only repriced: their
 * cache misses aren't caused by a pause.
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

  const parts: CostParts = {
    freshInput: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    cacheWriteDefault: 0,
    output: 0,
  };
  const turns: CacheTtlTurn[] = [];

  snapshots.forEach((turn, i) => {
    const prev = i > 0 && !turn.is_compaction ? snapshots[i - 1] : null;
    const gapMs = prev ? Date.parse(turn.started_at) - Date.parse(prev.started_at) : 0;

    let marker: CacheTtlMarker | null = null;
    let moved = 0;
    if (gapMs > ONE_HOUR_MS) {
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
  });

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

/** Tokens this turn rewrote that the previous turn had left in the cache. */
function keptByOneHour(prev: TokenSnapshot, turn: TokenSnapshot): number {
  const lost = prev.cache_read_tokens + prev.cache_write_tokens - turn.cache_read_tokens;
  return Math.max(0, Math.min(turn.cache_write_tokens, lost));
}

function simulatedParts(turn: TokenSnapshot, ttl: CacheTtl, readDelta: number): CostParts {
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

function actualParts(turn: TokenSnapshot): CostParts {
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

function addParts(sum: CostParts, add: CostParts): void {
  sum.freshInput += add.freshInput;
  sum.cacheRead += add.cacheRead;
  sum.cacheWrite5m += add.cacheWrite5m;
  sum.cacheWrite1h += add.cacheWrite1h;
  sum.output += add.output;
}

function costDelta(model: string | null, actual: CostParts, simulated: CostParts): number | null {
  const before = costBreakdown(model, actual);
  const after = costBreakdown(model, simulated);
  return before && after ? after.total - before.total : null;
}
