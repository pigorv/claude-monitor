import type Database from 'better-sqlite3';
import { sessionCostUsd } from '../shared/cost.js';

/** The session columns a stored cost is rebuilt from. */
interface SessionRow {
  id: string;
  model: string | null;
  total_input_tokens_billed: number | null;
  total_cache_read_tokens: number | null;
  total_cache_write_tokens: number | null;
  total_cache_write_5m_tokens: number | null;
  total_cache_write_1h_tokens: number | null;
  total_output_tokens: number | null;
}

/** The agent_relationships columns a stored cost is rebuilt from. */
interface AgentRow {
  model: string | null;
  input_tokens_total: number | null;
  output_tokens_total: number | null;
  cache_read_total: number | null;
  cache_write_5m_total: number | null;
  cache_write_1h_total: number | null;
}

/** Price one session from its stored token totals, without its transcript. */
function costFromStoredTokens(s: SessionRow, agentRows: AgentRow[]): number | null {
  // Undo the import-time agent-merge inflation of total_output_tokens.
  const mergedAgentOutput = agentRows.reduce(
    (sum, a) => sum + (a.input_tokens_total != null ? a.output_tokens_total ?? 0 : 0),
    0,
  );
  const cacheWrite = s.total_cache_write_tokens ?? 0;
  const cw5m = s.total_cache_write_5m_tokens ?? 0;
  const cw1h = s.total_cache_write_1h_tokens ?? 0;
  const parentParts = {
    freshInput: s.total_input_tokens_billed ?? 0,
    cacheRead: s.total_cache_read_tokens ?? 0,
    cacheWrite5m: cw5m,
    cacheWrite1h: cw1h,
    cacheWriteDefault: Math.max(0, cacheWrite - cw5m - cw1h),
    output: Math.max(0, (s.total_output_tokens ?? 0) - mergedAgentOutput),
  };

  const agentParts = agentRows.map((a) => ({
    model: a.model ?? null,
    freshInput: a.input_tokens_total ?? 0,
    cacheRead: a.cache_read_total ?? 0,
    cacheWrite5m: a.cache_write_5m_total ?? 0,
    cacheWrite1h: a.cache_write_1h_total ?? 0,
    output: a.output_tokens_total ?? 0,
  }));

  return sessionCostUsd(s.model, parentParts, agentParts);
}

const REQUIRED_COLUMNS = [
  'cost_estimate_usd',
  'model',
  'total_input_tokens_billed',
  'total_cache_read_tokens',
  'total_cache_write_tokens',
  'total_cache_write_5m_tokens',
  'total_cache_write_1h_tokens',
  'total_output_tokens',
];

function columnsOf(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((r) => r.name);
}

/**
 * Rewrite sessions.cost_estimate_usd from the stored token totals at the current
 * price list, through the same sessionCostUsd() path as the importer, so the
 * result matches a fresh import. With `onlyMissing`, sessions that already have
 * a cost are left alone. A session with no known model keeps what it has.
 *
 * Does nothing without the full sessions aggregate schema. Real DBs always have
 * it by migration 017, but the isolated per-migration test fixtures use a
 * minimal sessions table, and some have no agent_relationships.
 */
export function repriceSessions(
  db: Database.Database,
  { onlyMissing = false }: { onlyMissing?: boolean } = {},
): void {
  const sessionColumns = columnsOf(db, 'sessions');
  if (!REQUIRED_COLUMNS.every((c) => sessionColumns.includes(c))) return;

  const sessions = db
    .prepare(
      `SELECT id, model, total_input_tokens_billed, total_cache_read_tokens,
              total_cache_write_tokens, total_cache_write_5m_tokens,
              total_cache_write_1h_tokens, total_output_tokens
       FROM sessions
       ${onlyMissing ? 'WHERE cost_estimate_usd IS NULL' : ''}`,
    )
    .all() as SessionRow[];
  const agentStmt = columnsOf(db, 'agent_relationships').length > 0
    ? db.prepare(
        `SELECT model, input_tokens_total, output_tokens_total, cache_read_total,
                cache_write_5m_total, cache_write_1h_total
         FROM agent_relationships
         WHERE parent_session_id = ?`,
      )
    : null;
  const update = db.prepare('UPDATE sessions SET cost_estimate_usd = ? WHERE id = ?');

  for (const s of sessions) {
    const cost = costFromStoredTokens(s, (agentStmt?.all(s.id) ?? []) as AgentRow[]);
    if (cost !== null) update.run(cost, s.id);
  }
}
