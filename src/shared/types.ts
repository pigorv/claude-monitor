// ── String union types ──────────────────────────────────────────────

export type SessionStatus = 'running' | 'completed' | 'imported';

export type SessionSource = 'startup' | 'resume' | 'clear' | 'compact';

export type EventType =
  | 'session_start'
  | 'session_end'
  | 'tool_call_start'
  | 'tool_call_end'
  | 'subagent_start'
  | 'subagent_end'
  | 'compaction'
  | 'thinking'
  | 'assistant_message'
  | 'user_message'
  | 'notification';

export type EventSource = 'transcript_import';

// ── Database / domain interfaces ────────────────────────────────────

export interface Session {
  id: string;
  project_path: string;
  project_name: string | null;
  model: string | null;
  models_used: string | null;
  efforts_used: string | null;
  source: string | null;
  status: SessionStatus;
  started_at: string;
  ended_at: string | null;
  duration_ms: number | null;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cache_read_tokens: number;
  total_cache_write_tokens: number;
  total_input_tokens_billed: number;
  total_cache_write_5m_tokens: number;
  total_cache_write_1h_tokens: number;
  // Precomputed per-session cost in USD. Optional: populated by a dedicated
  // analysis pass via UPDATE, not part of the import insert payload (mirrors
  // last_imported_mtime below).
  cost_estimate_usd?: number | null;
  // Model replies in the main conversation (sub-agents excluded). Null until the
  // session is imported by a version that counts them. Optional: written via the
  // same UPDATE as cost_estimate_usd. Not the list's `turn_count`, which counts
  // user messages.
  assistant_response_count?: number | null;
  peak_context_pct: number | null;
  compaction_count: number;
  tool_call_count: number;
  subagent_count: number;
  summary: string | null;
  end_reason: string | null;
  transcript_path: string | null;
  metadata: string | null;
  invocations: string | null;
  started_with: string | null;
  agent_avg_compression: number | null;
  agent_total_tokens: number;
  agent_pressure_events: number;
  agent_compacted_count: number;
  peak_concurrency: number;
  // mtime of the transcript file at its last successful import (watcher bookkeeping).
  // Optional: written via a dedicated UPDATE, not part of insert/upsert payloads.
  last_imported_mtime?: number | null;
}

export interface Invocation {
  type: 'command' | 'skill';
  name: string;
}

export interface Event {
  id: number;
  session_id: string;
  agent_id: string | null;
  event_type: EventType;
  event_source: EventSource;
  tool_name: string | null;
  timestamp: string;
  sequence_num: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  context_pct: number | null;
  input_preview: string | null;
  input_data: string | null;
  output_preview: string | null;
  output_data: string | null;
  thinking_summary: string | null;
  thinking_text: string | null;
  duration_ms: number | null;
  metadata: string | null;
}

export interface AgentRelationship {
  id: number;
  parent_session_id: string;
  child_agent_id: string;
  child_transcript_path: string | null;
  prompt_preview: string | null;
  result_preview: string | null;
  prompt_data: string | null;
  result_data: string | null;
  started_at: string | null;
  ended_at: string | null;
  duration_ms: number | null;
  input_tokens_total: number | null;
  output_tokens_total: number | null;
  cache_read_total: number | null;
  cache_write_5m_total: number | null;
  cache_write_1h_total: number | null;
  model: string | null;
  tool_call_count: number;
  status: string;
  internal_tool_calls?: InternalToolCall[];
  prompt_tokens: number | null;
  result_tokens: number | null;
  peak_context_tokens: number | null;
  compression_ratio: number | null;
  agent_compaction_count: number;
  parent_headroom_at_return: number | null;
  parent_impact_pct: number | null;
  result_classification: string | null;
  execution_mode: string | null;
  files_read_count: number;
  files_total_tokens: number;
  spawn_timestamp: string | null;
  complete_timestamp: string | null;
}

// ── JSONL transcript types ──────────────────────────────────────────

export interface UsageInfo {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation_5m_input_tokens?: number;
  cache_creation_1h_input_tokens?: number;
  /** The transcript recorded no 5m/1h split; the parser assumed 5m. */
  cache_split_inferred?: boolean;
}

export interface ThinkingBlock {
  type: 'thinking';
  thinking: string;
  signature?: string;
}

export interface TextBlock {
  type: 'text';
  text: string;
}

export interface ToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  content: string;
  is_error?: boolean;
  agentId?: string;
  agentType?: string;
}

export type ContentBlock = ThinkingBlock | TextBlock | ToolUseBlock | ToolResultBlock;

export interface TranscriptMessage {
  uuid: string;
  parentUuid: string | null;
  type: 'user' | 'assistant' | 'system';
  timestamp: string;
  content: ContentBlock[];
  usage?: UsageInfo;
  sessionId?: string;
  cwd?: string;
  model?: string;
  effort?: string;
  messageId?: string;
}

// ── Analysis types ──────────────────────────────────────────────────

export interface ContextThresholds {
  model: string;
  maxTokens: number;
  autoCompactPct: number;
  warningPct: number;
  dangerPct: number;
}

export interface TokenDataPoint {
  timestamp: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  context_pct: number;
  event_type: string;
  is_compaction: boolean;
}

// ── Project types ──────────────────────────────────────────────────

export interface ProjectInfo {
  project_path: string;
  project_name: string;
  session_count: number;
}

// ── API response types ──────────────────────────────────────────────

export interface MiniTimelinePoint {
  context_pct: number;
  is_compaction: boolean;
}

/** A message-content search hit surfaced on a session row (issue #67). The
 * snippet wraps matched tokens in the SNIPPET_MARK_* control chars. `role`
 * reflects where the hit landed: a main-conversation user prompt, a main
 * assistant reply, or a sub-agent's internal turn (ranked lowest). */
export interface MessageMatch {
  snippet: string;
  role: 'user' | 'assistant' | 'subagent';
}

export interface SessionSummary {
  id: string;
  project_name: string;
  project_path?: string;
  model: string;
  models_used?: string[];
  /** Effort levels used in the session. Left out when none are stored. */
  efforts_used?: string[];
  status: string;
  started_at: string;
  duration_ms: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cache_read_tokens: number;
  total_cache_write_tokens: number;
  peak_context_pct: number;
  peak_tokens: number;
  compaction_count: number;
  tool_call_count: number;
  subagent_count: number;
  turn_count: number;
  summary: string;
  cost_estimate_usd?: number;
  mini_timeline?: MiniTimelinePoint[];
  invocations?: Invocation[];
  started_with?: Invocation;
  /** Present only when the active search matched this session's message
   * content rather than (or in addition to) its metadata. */
  message_match?: MessageMatch;
  /** Present only when an active-range filter is set: the latest event
   * timestamp inside the range. */
  last_active_in_range?: string;
}

export interface SessionListResponse {
  sessions: SessionSummary[];
  total: number;
  limit: number;
  offset: number;
}

export interface CompactionDetail {
  event_id: number;
  timestamp: string;
  tokens_before: number;
  tokens_after: number;
  trigger: 'auto' | 'manual';
  likely_dropped: string[];
}

export interface InternalToolCall {
  tool_name: string;
  file_path?: string;
  duration_ms?: number;
  result_char_count?: number;
  estimated_tokens?: number;
  input_preview?: string;
  result_preview?: string;
}

export interface AgentEfficiencyAggregates {
  total_agents: number;
  aggregate_tokens: number;
  avg_compression_ratio: number | null;
  agents_with_compaction: number;
  parent_pressure_events: number;
  avg_agent_duration_ms: number | null;
  peak_concurrency: number;
}

export interface LinkedSession {
  session_id: string;
  project_name: string | null;
  model: string | null;
  started_at: string;
  duration_ms: number | null;
  summary: string | null;
  relationship: 'planning_session' | 'implementation_session';
}

export interface FileActivityEntry {
  file_path: string;
  read_count: number;
  total_tokens: number;
  first_read: string;
  has_partial: boolean;
  is_reread_after_compaction: boolean;
  is_skill_file: boolean;
}

export interface FileActivityData {
  files: FileActivityEntry[];
  total_reread_tokens: number;
  reread_after_compaction_count: number;
  files_with_subagents: FileActivityEntry[];
  total_reread_tokens_with_subagents: number;
  reread_after_compaction_count_with_subagents: number;
}

export interface EventAnnotation {
  timestamp: string;  // ISO 8601 timestamp of the tool call
  marker_type: 'file_read' | 'file_write' | 'agent' | 'bash' | 'other_tool';
  tool_name: string;
  label: string;
  token_delta?: number;
}

export type TokenType =
  | 'input' | 'output' | 'cache_read' | 'cache_write_5m' | 'cache_write_1h';

export interface TokenBudgetByType {
  type: TokenType;
  tokens: number;
  // null when no model in the session resolves to a known price (mirrors the
  // nullable `cost_estimate_usd` on the list endpoint). Tokens stay real.
  cost: number | null;
}

export interface TokenBudget {
  billed_tokens: number;
  // null when the session has no priceable model (see TokenBudgetByType.cost).
  cost_total: number | null;
  parent: { tokens: number; cost: number | null; pct: number };
  agents: { tokens: number; cost: number | null; runs: number; pct: number };
  by_type: TokenBudgetByType[];        // exactly 5, fixed order
  context_peak: { pct: number; peak_tokens: number; max_tokens: number };
}

export interface SessionDetailResponse {
  /** The stored row, except that `efforts_used` is parsed (and left out when
   * none are stored). `models_used` stays the raw JSON string. */
  session: Omit<Session, 'efforts_used'> & { efforts_used?: string[] };
  token_timeline: TokenDataPoint[];
  agents: (AgentRelationship & { internal_tool_calls?: InternalToolCall[]; token_timeline?: TokenDataPoint[] })[];
  stats: SessionStats;
  compaction_details?: CompactionDetail[];
  event_count?: number;
  agent_efficiency?: AgentEfficiencyAggregates;
  linked_sessions?: LinkedSession[];
  file_activity?: FileActivityData;
  peak_parent_tokens?: number;
  event_annotations?: EventAnnotation[];
  token_budget: TokenBudget;
  transcript_exists: boolean;
}

// ── Cache TTL comparison (on demand, never stored) ──────────────────

export type CacheTtl = '5m' | '1h';

/**
 * What a pause did to a turn's cache in the simulation: `expired` = reads became
 * writes (5m), `kept` = writes became reads (1h), `expired_both` = the pause was
 * over 1h and the cache was gone, so neither TTL would have kept it.
 */
export type CacheTtlMarker = 'expired' | 'kept' | 'expired_both';

export type CacheTtlUnavailableReason =
  | 'transcript_missing' | 'ttl_unknown' | 'no_cache_writes' | 'totals_mismatch';

export type CacheTtlVerdict = 'switch' | 'keep' | 'no_difference';

/** A turn affected by the simulated TTL. Unaffected turns are not returned. */
export interface CacheTtlTurn {
  started_at: string;                  // first transcript line of the message
  ended_at: string;                    // last transcript line of the message
  prev_started_at: string;             // previous turn on the same model
  gap_ms: number;                      // prev_started_at → this turn's request
  marker: CacheTtlMarker;
  simulated_cache_read: number;
  tokens_moved: number;                // 0 for expired_both
  // Simulated − actual cost of this turn, including its repriced writes.
  // null when the model has no known price.
  cost_delta: number | null;
}

export interface CacheTtlComparison {
  status: 'ok' | 'unavailable';
  reason?: CacheTtlUnavailableReason;  // set when unavailable
  actual_ttl: CacheTtl | null;         // TTL with more write tokens; null when unknown
  mixed: boolean;                      // the main conversation wrote with both TTLs
  actual_cost: number | null;          // whole session, including sub-agents
  simulated_cost: number | null;       // whole session on the other TTL
  agents_cost: number | null;          // as billed, included in both totals
  diff: number | null;                 // simulated − actual
  diff_pct: number | null;             // |diff| / actual × 100, unrounded
  verdict: CacheTtlVerdict | null;
  turns: CacheTtlTurn[];               // affected turns when simulating the other TTL
}

export interface SessionStats {
  unique_tools: string[];
  tool_frequency: Record<string, number>;
  avg_tool_duration_ms: number;
  files_read: string[];
  files_written: string[];
}

export interface HealthResponse {
  status: 'ok';
  version: string;
  node_version?: string;
  platform?: string;
  db_path?: string;
  db_engine?: string;
  server_port?: number;
  db_size_bytes: number;
  session_count: number;
  event_count: number;
  oldest_session?: string | null;
  newest_session?: string | null;
}
