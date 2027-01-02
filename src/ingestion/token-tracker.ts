import { MODEL_THRESHOLDS, SONNET_1M_THRESHOLDS } from '../shared/constants.js';
import { contextWindowFor } from '../shared/cost.js';
import type { ContextThresholds, TranscriptMessage } from '../shared/types.js';

// ── Token snapshot computed from a single assistant message ─────────

export interface TokenSnapshot {
  /** Last transcript line of the message; compaction turns join on it. */
  timestamp: string;
  /** First transcript line of the message. In memory only, never stored. */
  started_at: string;
  /**
   * When the request was sent: the last user or tool-result line before the
   * message, else `started_at`. In memory only, never stored.
   */
  requested_at: string;
  /** Model that answered, or null when the transcript doesn't say. */
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_write_5m_tokens: number;
  cache_write_1h_tokens: number;
  /** The 5m/1h split is the parser's guess, not recorded in the transcript. */
  cache_split_inferred: boolean;
  context_pct: number;
  is_compaction: boolean;
}

// ── Session-level token aggregates ─────────────────────────────────

export interface TokenAggregates {
  total_input_tokens: number;
  total_output_tokens: number;
  total_cache_read_tokens: number;
  total_cache_write_tokens: number;
  total_input_tokens_billed: number;
  total_cache_write_5m_tokens: number;
  total_cache_write_1h_tokens: number;
  peak_context_pct: number;
  compaction_count: number;
}

// ── Threshold resolution ───────────────────────────────────────────

/**
 * Resolve model thresholds from a model string like "claude-opus-4-6".
 * Falls back to sonnet thresholds if the model family is unrecognized.
 */
export function resolveThreshold(model: string | null | undefined): ContextThresholds {
  if (!model) return MODEL_THRESHOLDS['sonnet'];

  const lower = model.toLowerCase();
  // Sonnets with a 1M context window (the [1m] marker or a default-1M model
  // like sonnet-5) follow the 1M compaction profile.
  if (lower.includes('sonnet') && (contextWindowFor(model) ?? 0) >= 1_000_000) return SONNET_1M_THRESHOLDS;
  for (const key of Object.keys(MODEL_THRESHOLDS)) {
    if (lower.includes(key)) return MODEL_THRESHOLDS[key];
  }

  return MODEL_THRESHOLDS['sonnet'];
}

/**
 * Estimate context utilization percentage from cumulative input tokens.
 * The context window is sourced from models.json (`contextWindowFor`),
 * falling back to the resolved family's threshold window.
 */
export function estimateContextPct(inputTokens: number, model: string | null | undefined): number {
  const maxTokens = contextWindowFor(model) ?? resolveThreshold(model).maxTokens;
  return (inputTokens / maxTokens) * 100;
}

// ── Core token tracking ────────────────────────────────────────────

/**
 * Detect compaction: a significant drop (>30%) in cumulative input tokens
 * between consecutive assistant messages.
 */
const COMPACTION_DROP_THRESHOLD = 0.30;

/**
 * Keep one line per messageId — the LAST occurrence, which carries the final
 * cumulative usage for a streamed message. Lines without a messageId are each
 * kept. Order is preserved. Shared by buildTokenSnapshots() and the subagent
 * token summation so both dedup identically.
 */
export function dedupeByMessageId(messages: TranscriptMessage[]): TranscriptMessage[] {
  const lastIndexById = new Map<string, number>();
  messages.forEach((m, i) => { if (m.messageId) lastIndexById.set(m.messageId, i); });
  return messages.filter((m, i) => !m.messageId || lastIndexById.get(m.messageId) === i);
}

/**
 * How many times the model answered in these messages: one per assistant
 * message, however many transcript lines it was streamed over. Every reply
 * counts, so a prompt answered through three tool calls adds up to four. Entries
 * whose usage is all zeros are skipped: Claude Code writes those itself (API
 * errors, "No response requested."), so the model didn't answer.
 */
export function countAssistantResponses(messages: TranscriptMessage[]): number {
  return dedupeByMessageId(messages).filter((m) => {
    if (m.type !== 'assistant') return false;
    if (!m.usage) return true;
    return (
      m.usage.input_tokens +
        m.usage.output_tokens +
        (m.usage.cache_read_input_tokens ?? 0) +
        (m.usage.cache_creation_input_tokens ?? 0) >
      0
    );
  }).length;
}

interface MessageTimes {
  started_at: string;
  requested_at: string;
}

/**
 * When each assistant message was requested and when its FIRST line was
 * written. Keyed by messageId, or by the line itself when it has none.
 */
function assistantMessageTimes(
  messages: TranscriptMessage[],
): Map<string | TranscriptMessage, MessageTimes> {
  const times = new Map<string | TranscriptMessage, MessageTimes>();
  // Last user line since the previous assistant message started.
  let lastUserAt: string | null = null;
  for (const m of messages) {
    if (m.type === 'user') lastUserAt = m.timestamp;
    if (m.type !== 'assistant') continue;
    const key = m.messageId ?? m;
    if (times.has(key)) continue;
    times.set(key, { started_at: m.timestamp, requested_at: lastUserAt ?? m.timestamp });
    lastUserAt = null;
  }
  return times;
}

/**
 * Build an ordered array of TokenSnapshots from parsed transcript messages.
 * Only assistant messages with usage info contribute snapshots.
 */
export function buildTokenSnapshots(
  messages: TranscriptMessage[],
  model?: string | null,
): TokenSnapshot[] {
  const snapshots: TokenSnapshot[] = [];
  let prevInputTokens = 0;

  const deduped = dedupeByMessageId(messages);
  const timesByMessage = assistantMessageTimes(messages);

  for (const msg of deduped) {
    if (msg.type !== 'assistant' || !msg.usage) continue;

    const resolvedModel = model ?? msg.model ?? null;
    const inputTokens = msg.usage.input_tokens;
    const outputTokens = msg.usage.output_tokens;
    const cacheRead = msg.usage.cache_read_input_tokens ?? 0;
    const cacheWrite = msg.usage.cache_creation_input_tokens ?? 0;
    const cacheWrite5m = msg.usage.cache_creation_5m_input_tokens ?? 0;
    const cacheWrite1h = msg.usage.cache_creation_1h_input_tokens ?? 0;

    // Effective context = new tokens + cached tokens (already in context window)
    // All three components are in the context window:
    // - input_tokens: non-cached input
    // - cache_read: tokens read from cache
    // - cache_write: tokens being written to cache for the first time
    const effectiveContextTokens = inputTokens + cacheRead + cacheWrite;

    // Skip zero-token messages (empty responses after /exit, etc.)
    if (effectiveContextTokens === 0 && outputTokens === 0) continue;

    // Detect compaction: significant drop in effective context tokens
    // Skip zero-token messages (incomplete/empty messages at session boundaries)
    const isCompaction =
      prevInputTokens > 0 &&
      effectiveContextTokens > 0 &&
      effectiveContextTokens < prevInputTokens * (1 - COMPACTION_DROP_THRESHOLD);

    const times = timesByMessage.get(msg.messageId ?? msg);

    snapshots.push({
      timestamp: msg.timestamp,
      started_at: times?.started_at ?? msg.timestamp,
      requested_at: times?.requested_at ?? msg.timestamp,
      model: msg.model ?? null,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_tokens: cacheRead,
      cache_write_tokens: cacheWrite,
      cache_write_5m_tokens: cacheWrite5m,
      cache_write_1h_tokens: cacheWrite1h,
      cache_split_inferred: msg.usage.cache_split_inferred ?? false,
      context_pct: estimateContextPct(effectiveContextTokens, resolvedModel),
      is_compaction: isCompaction,
    });

    prevInputTokens = effectiveContextTokens;
  }

  return snapshots;
}

/**
 * Compute aggregate token stats from snapshots.
 *
 * After streaming dedup (handled upstream), each snapshot represents one
 * unique API call. The per-call token fields are:
 *
 *   - output_tokens: tokens generated in THIS call (incremental) -- sum gives total output
 *   - cache_read_tokens: tokens served from cache in THIS call (incremental) -- sum gives total reads
 *   - cache_write_tokens: tokens written to cache in THIS call (incremental) -- sum gives total writes
 *   - input_tokens: non-cached input tokens in THIS call
 *
 * total_input_tokens uses the MAX effective context (input + cache_read + cache_write)
 * across all snapshots, representing peak context window usage. This correctly
 * handles compaction resets -- summing would double-count pre/post compaction tokens.
 */
export function computeAggregates(snapshots: TokenSnapshot[]): TokenAggregates {
  if (snapshots.length === 0) {
    return {
      total_input_tokens: 0,
      total_output_tokens: 0,
      total_cache_read_tokens: 0,
      total_cache_write_tokens: 0,
      total_input_tokens_billed: 0,
      total_cache_write_5m_tokens: 0,
      total_cache_write_1h_tokens: 0,
      peak_context_pct: 0,
      compaction_count: 0,
    };
  }

  // Effective context = input + cache_read + cache_write per snapshot.
  // Use the max effective context seen (handles compaction resets).
  let maxEffectiveContext = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalInputBilled = 0;
  let total5m = 0;
  let total1h = 0;
  let peakContextPct = 0;
  let compactionCount = 0;

  for (const s of snapshots) {
    const effective = s.input_tokens + s.cache_read_tokens + s.cache_write_tokens;
    if (effective > maxEffectiveContext) maxEffectiveContext = effective;
    totalOutput += s.output_tokens;
    totalCacheRead += s.cache_read_tokens;
    totalCacheWrite += s.cache_write_tokens;
    totalInputBilled += s.input_tokens;
    total5m += s.cache_write_5m_tokens;
    total1h += s.cache_write_1h_tokens;
    if (s.context_pct > peakContextPct) peakContextPct = s.context_pct;
    if (s.is_compaction) compactionCount++;
  }

  return {
    total_input_tokens: maxEffectiveContext,
    total_output_tokens: totalOutput,
    total_cache_read_tokens: totalCacheRead,
    total_cache_write_tokens: totalCacheWrite,
    total_input_tokens_billed: totalInputBilled,
    total_cache_write_5m_tokens: total5m,
    total_cache_write_1h_tokens: total1h,
    peak_context_pct: Math.round(peakContextPct * 100) / 100,
    compaction_count: compactionCount,
  };
}
