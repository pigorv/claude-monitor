import type Database from 'better-sqlite3';
import type { Session, AgentRelationship, TokenDataPoint, LinkedSession, ProjectInfo } from '../../shared/types.js';
import { getDb, onDbClose } from '../connection.js';
import { buildFtsMatch } from './fts-match.js';
import { collapseTimelineByUsage } from './events.js';

// ── Cached prepared statements ──────────────────────────────────────
let _insertSessionStmt: Database.Statement | null = null;
let _upsertSessionStmt: Database.Statement | null = null;
let _getSessionStmt: Database.Statement | null = null;
let _deleteSessionStmt: Database.Statement | null = null;
let _sessionExistsStmt: Database.Statement | null = null;
let _setImportedMtimeStmt: Database.Statement | null = null;
let _getImportedMtimesStmt: Database.Statement | null = null;
let _setImportCheckpointStmt: Database.Statement | null = null;
let _getImportCheckpointStmt: Database.Statement | null = null;
let _getAgentRelStmt: Database.Statement | null = null;
let _agentTokenTimelineStmt: Database.Statement | null = null;
let _allAgentTokenTimelinesStmt: Database.Statement | null = null;
let _insertSessionLinkStmt: Database.Statement | null = null;
let _getLinkedSourceStmt: Database.Statement | null = null;
let _getLinkedTargetStmt: Database.Statement | null = null;
let _agentToolCallsStmt: Database.Statement | null = null;
let _allAgentToolCallsStmt: Database.Statement | null = null;
let _listProjectsStmt: Database.Statement | null = null;

onDbClose(() => {
  _insertSessionStmt = _upsertSessionStmt = _getSessionStmt = _deleteSessionStmt =
    _sessionExistsStmt = _setImportedMtimeStmt = _getImportedMtimesStmt =
    _setImportCheckpointStmt = _getImportCheckpointStmt =
    _getAgentRelStmt = _agentTokenTimelineStmt =
    _allAgentTokenTimelinesStmt = _insertSessionLinkStmt = _getLinkedSourceStmt =
    _getLinkedTargetStmt = _agentToolCallsStmt = _allAgentToolCallsStmt =
    _listProjectsStmt = null;
});

export function insertSession(session: Session): void {
  const db = getDb();
  _insertSessionStmt ??= db.prepare(`
    INSERT INTO sessions (
      id, project_path, project_name, model, models_used, efforts_used, source, status, started_at, ended_at,
      duration_ms, total_input_tokens, total_output_tokens, total_cache_read_tokens,
      total_cache_write_tokens, total_input_tokens_billed, total_cache_write_5m_tokens,
      total_cache_write_1h_tokens, peak_context_pct, compaction_count, tool_call_count,
      subagent_count, summary, end_reason, transcript_path, metadata, invocations, started_with
    ) VALUES (
      @id, @project_path, @project_name, @model, @models_used, @efforts_used, @source, @status, @started_at, @ended_at,
      @duration_ms, @total_input_tokens, @total_output_tokens, @total_cache_read_tokens,
      @total_cache_write_tokens, @total_input_tokens_billed, @total_cache_write_5m_tokens,
      @total_cache_write_1h_tokens, @peak_context_pct, @compaction_count, @tool_call_count,
      @subagent_count, @summary, @end_reason, @transcript_path, @metadata, @invocations, @started_with
    )
  `);
  _insertSessionStmt.run(session);
}

export function upsertSession(session: Session): void {
  const db = getDb();
  _upsertSessionStmt ??= db.prepare(`
    INSERT INTO sessions (
      id, project_path, project_name, model, models_used, efforts_used, source, status, started_at, ended_at,
      duration_ms, total_input_tokens, total_output_tokens, total_cache_read_tokens,
      total_cache_write_tokens, total_input_tokens_billed, total_cache_write_5m_tokens,
      total_cache_write_1h_tokens, peak_context_pct, compaction_count, tool_call_count,
      subagent_count, summary, end_reason, transcript_path, metadata, invocations, started_with
    ) VALUES (
      @id, @project_path, @project_name, @model, @models_used, @efforts_used, @source, @status, @started_at, @ended_at,
      @duration_ms, @total_input_tokens, @total_output_tokens, @total_cache_read_tokens,
      @total_cache_write_tokens, @total_input_tokens_billed, @total_cache_write_5m_tokens,
      @total_cache_write_1h_tokens, @peak_context_pct, @compaction_count, @tool_call_count,
      @subagent_count, @summary, @end_reason, @transcript_path, @metadata, @invocations, @started_with
    )
    ON CONFLICT(id) DO UPDATE SET
      project_path = excluded.project_path,
      project_name = excluded.project_name,
      model = COALESCE(excluded.model, model),
      models_used = COALESCE(excluded.models_used, models_used),
      efforts_used = COALESCE(excluded.efforts_used, efforts_used),
      source = COALESCE(excluded.source, source),
      status = excluded.status,
      started_at = excluded.started_at,
      ended_at = COALESCE(excluded.ended_at, ended_at),
      duration_ms = COALESCE(excluded.duration_ms, duration_ms),
      total_input_tokens = excluded.total_input_tokens,
      total_output_tokens = excluded.total_output_tokens,
      total_cache_read_tokens = excluded.total_cache_read_tokens,
      total_cache_write_tokens = excluded.total_cache_write_tokens,
      total_input_tokens_billed = excluded.total_input_tokens_billed,
      total_cache_write_5m_tokens = excluded.total_cache_write_5m_tokens,
      total_cache_write_1h_tokens = excluded.total_cache_write_1h_tokens,
      peak_context_pct = COALESCE(excluded.peak_context_pct, peak_context_pct),
      compaction_count = excluded.compaction_count,
      tool_call_count = excluded.tool_call_count,
      subagent_count = excluded.subagent_count,
      summary = COALESCE(excluded.summary, summary),
      end_reason = COALESCE(excluded.end_reason, end_reason),
      transcript_path = COALESCE(excluded.transcript_path, transcript_path),
      metadata = COALESCE(excluded.metadata, metadata),
      invocations = COALESCE(excluded.invocations, invocations),
      started_with = COALESCE(excluded.started_with, started_with)
  `);
  _upsertSessionStmt.run(session);
}

export function getSession(id: string): Session | undefined {
  const db = getDb();
  _getSessionStmt ??= db.prepare('SELECT * FROM sessions WHERE id = ?');
  return _getSessionStmt.get(id) as Session | undefined;
}

export interface SessionFilters {
  project?: string;
  projectExact?: string;
  status?: string;
  model?: string;
  since?: string;
  until?: string;
  q?: string;
  /** Activity range, half-open `[activeFrom, activeTo)`. Applied only when both are set. */
  activeFrom?: string;
  activeTo?: string;
  sort?: string;
  order?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

const ALLOWED_SORT_COLUMNS = new Set([
  'started_at', 'duration_ms', 'total_input_tokens',
  'compaction_count', 'tool_call_count', 'subagent_count',
  'project_name', 'model', 'peak_context_pct',
]);

/** Columns needed by sessionToSummary() — excludes large TEXT fields like metadata */
const SESSION_LIST_COLUMNS = `
  id, project_path, project_name, model, models_used, efforts_used, source, status, started_at, ended_at,
  duration_ms, total_input_tokens, total_output_tokens, total_cache_read_tokens,
  total_cache_write_tokens, peak_context_pct, compaction_count, tool_call_count,
  subagent_count, summary, end_reason, transcript_path, invocations, started_with,
  cost_estimate_usd
`;

/**
 * Activity-range filter: the session has at least one event with
 * `@activeFrom <= timestamp < @activeTo`. The cheap `started_at` pre-filter
 * prunes sessions that began after the range. Don't add the mirror check on
 * `ended_at`: it is the parent transcript's last message, and sub-agent events
 * can be later than that. The bound is half-open because timestamps
 * compare as strings: a stamp without milliseconds (`…23:59:59Z`) sorts after
 * `…23:59:59.999Z`, but below the next midnight. Expects the outer `sessions`
 * table aliased `s`; the EXISTS probe uses `idx_events_session_time`.
 */
const ACTIVE_RANGE_CONDITION = `started_at < @activeTo
  AND EXISTS (SELECT 1 FROM events e WHERE e.session_id = s.id
              AND e.timestamp >= @activeFrom AND e.timestamp < @activeTo)`;

/** Latest in-range event timestamp; selected only when a range is set. */
const LAST_ACTIVE_IN_RANGE_COLUMN = `(SELECT MAX(e.timestamp) FROM events e WHERE e.session_id = s.id
    AND e.timestamp >= @activeFrom AND e.timestamp < @activeTo) AS last_active_in_range`;

export type SessionListRow = Session & { last_active_in_range?: string | null };

export function listSessions(
  filters: SessionFilters = {},
): { sessions: SessionListRow[]; total: number; ftsMatch: string | null } {
  const db = getDb();
  const conditions: string[] = [];
  const params: Record<string, unknown> = {};

  if (filters.projectExact) {
    conditions.push('project_path = @projectExact');
    params.projectExact = filters.projectExact;
  } else if (filters.project) {
    conditions.push('project_path LIKE @project');
    params.project = `%${filters.project}%`;
  }
  if (filters.status) {
    conditions.push('status = @status');
    params.status = filters.status;
  }
  if (filters.model) {
    conditions.push('(model LIKE @model OR models_used LIKE @model)');
    params.model = `%${filters.model}%`;
  }
  if (filters.since) {
    conditions.push('started_at >= @since');
    params.since = filters.since;
  }
  if (filters.until) {
    conditions.push('started_at <= @until');
    params.until = filters.until;
  }
  const hasActiveRange = Boolean(filters.activeFrom && filters.activeTo);
  if (hasActiveRange) {
    conditions.push(`(${ACTIVE_RANGE_CONDITION})`);
    params.activeFrom = filters.activeFrom;
    params.activeTo = filters.activeTo;
  }
  const activeColumn = hasActiveRange ? `, ${LAST_ACTIVE_IN_RANGE_COLUMN}` : '';

  // Free-text query (issue #67). When the text yields an FTS expression we also
  // search user/assistant message content and rank by where the hit landed
  // (the `ftsMatch` branch below). When it doesn't (no `q`, or all-punctuation
  // `q` like "!!!"), it stays a metadata-only substring match — unchanged.
  const metadataMatch = '(project_name LIKE @q OR project_path LIKE @q OR summary LIKE @q)';
  const ftsMatch = filters.q ? buildFtsMatch(filters.q) : null;
  if (filters.q) {
    // LIKE with leading % cannot use indexes — acceptable for <10K sessions
    params.q = `%${filters.q}%`;
  }
  if (filters.q && !ftsMatch) {
    conditions.push(metadataMatch);
  }

  const orderExpr =
    filters.sort === 'cost_estimate_usd'
      ? 'COALESCE(cost_estimate_usd, 0)'
      : filters.sort && ALLOWED_SORT_COLUMNS.has(filters.sort)
        ? filters.sort
        : 'started_at';
  const sortOrder = filters.order === 'asc' ? 'ASC' : 'DESC';
  const limit = filters.limit ?? 50;
  const offset = filters.offset ?? 0;

  if (ftsMatch) {
    // Rank sessions by their best (lowest-number) match tier:
    //   1 = metadata hit OR a hit in the session's first (main) user message
    //   2 = other main user-message hits   3 = main assistant-message hits
    //   4 = sub-agent message hits (agent_id NOT NULL) — internal orchestration
    //       turns, always ranked last
    // then fall back to the caller's sort. The FTS MATCH uses the events_fts
    // index (verified via EXPLAIN QUERY PLAN) rather than scanning `events`.
    // `firstuser` is restricted to main-session turns (agent_id IS NULL) so
    // "first user message" means the session's opening prompt — mirroring the
    // agent_id IS NULL convention in getTurnCountsForSessions.
    params.fts = ftsMatch;
    const extra = conditions.length > 0 ? `AND ${conditions.join(' AND ')}` : '';
    const rows = db.prepare(`
      WITH matched AS (
        SELECT e.session_id, e.event_type, e.sequence_num, e.agent_id
        FROM events_fts f JOIN events e ON e.id = f.rowid
        WHERE events_fts MATCH @fts
      ),
      firstuser AS (
        SELECT session_id, MIN(sequence_num) AS first_seq FROM events
        WHERE event_type = 'user_message' AND agent_id IS NULL
          AND session_id IN (SELECT DISTINCT session_id FROM matched)
        GROUP BY session_id
      ),
      content_rank AS (
        -- Tier priority (user > assistant > sub-agent) is mirrored by
        -- getMessageMatchesForSessions' snippet ranking — keep them in sync.
        SELECT m.session_id,
          MIN(CASE
            WHEN m.agent_id IS NOT NULL THEN 4
            WHEN m.event_type = 'user_message' AND m.sequence_num = fu.first_seq THEN 1
            WHEN m.event_type = 'user_message' THEN 2
            ELSE 3 END) AS content_tier
        FROM matched m LEFT JOIN firstuser fu ON fu.session_id = m.session_id
        GROUP BY m.session_id
      )
      SELECT ${SESSION_LIST_COLUMNS}${activeColumn},
        min(
          CASE WHEN ${metadataMatch} THEN 1 ELSE 99 END,
          coalesce(cr.content_tier, 99)
        ) AS match_tier,
        COUNT(*) OVER() AS _total
      FROM sessions s
      LEFT JOIN content_rank cr ON cr.session_id = s.id
      WHERE (${metadataMatch} OR cr.session_id IS NOT NULL) ${extra}
      ORDER BY match_tier ASC, ${orderExpr} ${sortOrder}, id ASC
      LIMIT @limit OFFSET @offset
    `).all({ ...params, limit, offset }) as (SessionListRow & { _total: number; match_tier: number })[];

    const total = rows.length > 0 ? rows[0]._total : 0;
    return { sessions: rows, total, ftsMatch };
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  // Single query with window function to get total count + paginated rows in one
  // pass. `id` is a stable tiebreaker so pagination stays deterministic when the
  // primary key has ties (e.g. many sessions at 0% peak context).
  const rows = db.prepare(
    `SELECT ${SESSION_LIST_COLUMNS}${activeColumn}, COUNT(*) OVER() as _total FROM sessions s ${where} ORDER BY ${orderExpr} ${sortOrder}, id ASC LIMIT @limit OFFSET @offset`,
  ).all({ ...params, limit, offset }) as (SessionListRow & { _total: number })[];

  const total = rows.length > 0 ? rows[0]._total : 0;

  return { sessions: rows, total, ftsMatch };
}

export function updateSession(id: string, updates: Partial<Omit<Session, 'id'>>): void {
  const db = getDb();
  const setClauses: string[] = [];
  const params: Record<string, unknown> = { id };

  for (const [key, value] of Object.entries(updates)) {
    setClauses.push(`${key} = @${key}`);
    params[key] = value;
  }

  if (setClauses.length === 0) return;

  db.prepare(`UPDATE sessions SET ${setClauses.join(', ')} WHERE id = @id`).run(params);
}

export function deleteSession(id: string): void {
  const db = getDb();
  _deleteSessionStmt ??= db.prepare('DELETE FROM sessions WHERE id = ?');
  _deleteSessionStmt.run(id);
}

export function sessionExists(id: string): boolean {
  const db = getDb();
  _sessionExistsStmt ??= db.prepare('SELECT 1 FROM sessions WHERE id = ?');
  const row = _sessionExistsStmt.get(id);
  return row !== undefined;
}

/**
 * Record the mtime of the transcript file version that was imported (or, for a
 * session that has none stored, the mtime seen when its import was skipped). The
 * watcher seeds from these values on startup.
 */
export function setSessionImportedMtime(id: string, mtimeMs: number): void {
  const db = getDb();
  _setImportedMtimeStmt ??= db.prepare('UPDATE sessions SET last_imported_mtime = ? WHERE id = ?');
  _setImportedMtimeStmt.run(mtimeMs, id);
}

/**
 * Return the persisted transcript path + last-imported mtime for every session
 * that has both, so the watcher can decide which files changed while it was down.
 */
export function getImportedMtimes(): { transcript_path: string; last_imported_mtime: number }[] {
  const db = getDb();
  _getImportedMtimesStmt ??= db.prepare(
    'SELECT transcript_path, last_imported_mtime FROM sessions WHERE transcript_path IS NOT NULL AND last_imported_mtime IS NOT NULL',
  );
  return _getImportedMtimesStmt.all() as { transcript_path: string; last_imported_mtime: number }[];
}

/**
 * Persist the transcript import checkpoint after a successful import: the byte
 * length consumed (`sizeBytes`), a hash over that prefix (`prefixHash`), and the
 * file mtime (`mtimeMs`). A later incremental tick reads these back to decide
 * whether the already-imported prefix changed before trusting a tail-append.
 */
export function setSessionImportCheckpoint(
  id: string,
  { sizeBytes, prefixHash, mtimeMs }: { sizeBytes: number; prefixHash: string; mtimeMs: number },
): void {
  const db = getDb();
  _setImportCheckpointStmt ??= db.prepare(
    'UPDATE sessions SET last_imported_size = ?, last_imported_prefix_hash = ?, last_imported_mtime = ? WHERE id = ?',
  );
  _setImportCheckpointStmt.run(sizeBytes, prefixHash, mtimeMs, id);
}

/**
 * Return the persisted import checkpoint for a session, or undefined if the row
 * does not exist. Individual columns are null when no checkpoint was ever written.
 */
export function getSessionImportCheckpoint(id: string):
  | {
      last_imported_size: number | null;
      last_imported_prefix_hash: string | null;
      last_imported_mtime: number | null;
    }
  | undefined {
  const db = getDb();
  _getImportCheckpointStmt ??= db.prepare(
    'SELECT last_imported_size, last_imported_prefix_hash, last_imported_mtime FROM sessions WHERE id = ?',
  );
  return _getImportCheckpointStmt.get(id) as
    | {
        last_imported_size: number | null;
        last_imported_prefix_hash: string | null;
        last_imported_mtime: number | null;
      }
    | undefined;
}

export function listProjects(): ProjectInfo[] {
  const db = getDb();
  _listProjectsStmt ??= db.prepare(`
    SELECT project_path, project_name, COUNT(*) as session_count
    FROM sessions
    GROUP BY project_path
    ORDER BY session_count DESC
  `);
  return _listProjectsStmt.all() as ProjectInfo[];
}

export function getAgentRelationships(sessionId: string): AgentRelationship[] {
  const db = getDb();
  _getAgentRelStmt ??= db.prepare(`
    SELECT
      id, parent_session_id, child_agent_id, child_transcript_path,
      prompt_preview, result_preview, prompt_data, result_data,
      started_at, ended_at,
      duration_ms, input_tokens_total, output_tokens_total,
      cache_read_total, cache_write_5m_total, cache_write_1h_total,
      model, tool_call_count, status, prompt_tokens, result_tokens,
      peak_context_tokens, compression_ratio, agent_compaction_count,
      parent_headroom_at_return, parent_impact_pct, result_classification,
      execution_mode, files_read_count, files_total_tokens,
      spawn_timestamp, complete_timestamp
    FROM agent_relationships WHERE parent_session_id = ?
  `);
  return _getAgentRelStmt.all(sessionId) as AgentRelationship[];
}

export interface AgentToolCallRow {
  tool_name: string;
  file_path: string | null;
  duration_ms: number | null;
  result_char_count: number | null;
  input_preview: string | null;
  result_preview: string | null;
}

export function updateAgentRelationship(
  parentSessionId: string,
  childAgentId: string,
  updates: Partial<Omit<AgentRelationship, 'id' | 'parent_session_id' | 'child_agent_id'>>,
): void {
  const db = getDb();
  const setClauses: string[] = [];
  const params: Record<string, unknown> = { parentSessionId, childAgentId };

  for (const [key, value] of Object.entries(updates)) {
    if (value !== undefined) {
      setClauses.push(`${key} = @${key}`);
      params[key] = value;
    }
  }

  if (setClauses.length === 0) return;

  db.prepare(
    `UPDATE agent_relationships SET ${setClauses.join(', ')} WHERE parent_session_id = @parentSessionId AND child_agent_id = @childAgentId`,
  ).run(params);
}

export function getAgentTokenTimeline(sessionId: string, agentId: string): TokenDataPoint[] {
  const db = getDb();
  _agentTokenTimelineStmt ??= db.prepare(`
    SELECT
      timestamp,
      COALESCE(input_tokens, 0) as input_tokens,
      COALESCE(output_tokens, 0) as output_tokens,
      COALESCE(cache_read_tokens, 0) as cache_read_tokens,
      COALESCE(cache_write_tokens, 0) as cache_write_tokens,
      COALESCE(context_pct, 0) as context_pct,
      event_type,
      CASE WHEN event_type = 'compaction' THEN 1 ELSE 0 END as is_compaction
    FROM events
    WHERE session_id = ? AND agent_id = ? AND input_tokens IS NOT NULL
    ORDER BY sequence_num ASC, timestamp ASC
  `);
  const rows = _agentTokenTimelineStmt.all(sessionId, agentId) as TokenDataPoint[];
  return collapseTimelineByUsage(rows);
}

export function getAllAgentTokenTimelines(sessionId: string): Map<string, TokenDataPoint[]> {
  const db = getDb();
  _allAgentTokenTimelinesStmt ??= db.prepare(`
    SELECT
      agent_id,
      timestamp,
      COALESCE(input_tokens, 0) as input_tokens,
      COALESCE(output_tokens, 0) as output_tokens,
      COALESCE(cache_read_tokens, 0) as cache_read_tokens,
      COALESCE(cache_write_tokens, 0) as cache_write_tokens,
      COALESCE(context_pct, 0) as context_pct,
      event_type,
      CASE WHEN event_type = 'compaction' THEN 1 ELSE 0 END as is_compaction
    FROM events
    WHERE session_id = ? AND agent_id IS NOT NULL AND input_tokens IS NOT NULL
    ORDER BY agent_id, sequence_num ASC, timestamp ASC
  `);
  const rows = _allAgentTokenTimelinesStmt.all(sessionId) as (TokenDataPoint & { agent_id: string })[];

  const map = new Map<string, TokenDataPoint[]>();
  for (const row of rows) {
    const agentId = row.agent_id;
    let list = map.get(agentId);
    if (!list) {
      list = [];
      map.set(agentId, list);
    }
    list.push(row);
  }
  // Collapse each agent's timeline independently — never merge rows across
  // agents (the grouped rows carry an extra agent_id field the helper ignores).
  for (const [agentId, list] of map) {
    map.set(agentId, collapseTimelineByUsage(list));
  }
  return map;
}

// ── Session linking ─────────────────────────────────────────────────

export function insertSessionLink(sourceId: string, targetId: string, linkType: string = 'plan_implementation'): void {
  const db = getDb();
  _insertSessionLinkStmt ??= db.prepare(`
    INSERT OR IGNORE INTO session_links (source_session_id, target_session_id, link_type)
    VALUES (?, ?, ?)
  `);
  _insertSessionLinkStmt.run(sourceId, targetId, linkType);
}

export function getLinkedSessions(sessionId: string): LinkedSession[] {
  const db = getDb();

  // Use UNION ALL so each branch can use its respective index
  _getLinkedSourceStmt ??= db.prepare(`
    SELECT
      sl.link_type,
      sl.source_session_id,
      sl.target_session_id,
      s.id as session_id,
      s.project_name,
      s.model,
      s.started_at,
      s.duration_ms,
      s.summary
    FROM session_links sl
    JOIN sessions s ON s.id = sl.target_session_id
    WHERE sl.source_session_id = ?
  `);
  _getLinkedTargetStmt ??= db.prepare(`
    SELECT
      sl.link_type,
      sl.source_session_id,
      sl.target_session_id,
      s.id as session_id,
      s.project_name,
      s.model,
      s.started_at,
      s.duration_ms,
      s.summary
    FROM session_links sl
    JOIN sessions s ON s.id = sl.source_session_id
    WHERE sl.target_session_id = ?
  `);

  type LinkedRow = {
    link_type: string;
    source_session_id: string;
    target_session_id: string;
    session_id: string;
    project_name: string | null;
    model: string | null;
    started_at: string;
    duration_ms: number | null;
    summary: string | null;
  };

  const sourceRows = _getLinkedSourceStmt.all(sessionId) as LinkedRow[];
  const targetRows = _getLinkedTargetStmt.all(sessionId) as LinkedRow[];

  const mapRow = (row: LinkedRow): LinkedSession => ({
    session_id: row.session_id,
    project_name: row.project_name,
    model: row.model,
    started_at: row.started_at,
    duration_ms: row.duration_ms,
    summary: row.summary,
    relationship: row.source_session_id === sessionId
      ? 'implementation_session' as const
      : 'planning_session' as const,
  });

  return [...sourceRows.map(mapRow), ...targetRows.map(mapRow)];
}

export function getAgentToolCalls(sessionId: string, agentId: string): AgentToolCallRow[] {
  const db = getDb();
  _agentToolCallsStmt ??= db.prepare(`
    SELECT
      tool_name,
      json_extract(input_data, '$.file_path') as file_path,
      duration_ms,
      length(output_data) as result_char_count,
      substr(input_data, 1, 200) as input_preview,
      substr(output_data, 1, 200) as result_preview
    FROM events
    WHERE session_id = ? AND agent_id = ? AND tool_name IS NOT NULL
    ORDER BY sequence_num ASC, timestamp ASC
  `);
  return _agentToolCallsStmt.all(sessionId, agentId) as AgentToolCallRow[];
}

/**
 * Batch-fetch tool calls for ALL agents in a session in a single query.
 * Returns a map of agentId → AgentToolCallRow[].
 */
export function getAllAgentToolCalls(sessionId: string): Map<string, AgentToolCallRow[]> {
  const db = getDb();
  _allAgentToolCallsStmt ??= db.prepare(`
    SELECT
      agent_id,
      tool_name,
      json_extract(input_data, '$.file_path') as file_path,
      duration_ms,
      length(output_data) as result_char_count,
      substr(input_data, 1, 200) as input_preview,
      substr(output_data, 1, 200) as result_preview
    FROM events
    WHERE session_id = ? AND agent_id IS NOT NULL AND tool_name IS NOT NULL
    ORDER BY agent_id, sequence_num ASC, timestamp ASC
  `);
  const rows = _allAgentToolCallsStmt.all(sessionId) as (AgentToolCallRow & { agent_id: string })[];

  const map = new Map<string, AgentToolCallRow[]>();
  for (const row of rows) {
    let list = map.get(row.agent_id);
    if (!list) {
      list = [];
      map.set(row.agent_id, list);
    }
    list.push(row);
  }
  return map;
}
