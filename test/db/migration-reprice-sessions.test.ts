import { describe, it, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../../src/db/migrations.js';

/**
 * Migration 020 recalculates stored costs at the current price list. Each test
 * seeds rows priced the way 0.9.0 priced them, then rewinds the id-20 marker and
 * re-runs so the migration applies to them.
 */
describe('migration 020 — reprice sessions', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
  });
  afterEach(() => db.close());

  function insertSession(id: string, model: string, cost: number | null): void {
    db.prepare(
      `INSERT INTO sessions
         (id, project_path, started_at, model, total_input_tokens_billed, total_cache_read_tokens,
          total_cache_write_tokens, total_cache_write_5m_tokens, total_cache_write_1h_tokens,
          total_output_tokens, cost_estimate_usd)
       VALUES (?, '/p', '2026-12-22T00:00:00.000Z', ?, 100000, 20000000, 1000000, 1000000, 0, 200000, ?)`,
    ).run(id, model, cost);
  }

  function reapply(): void {
    db.prepare('DELETE FROM _migrations WHERE id = 20').run();
    runMigrations(db);
  }

  function costOf(id: string): number | null {
    return (db.prepare('SELECT cost_estimate_usd c FROM sessions WHERE id = ?').get(id) as {
      c: number | null;
    }).c;
  }

  it('corrects sessions stored at an outdated price', () => {
    insertSession('sonnet', 'claude-sonnet-5', 13.05);
    insertSession('opus', 'claude-opus-5-6', 21.75);

    reapply();

    // 0.1M in + 20M cache read + 1M 5m write + 0.2M out
    assert.equal(costOf('sonnet'), 8.7); // 0.2 + 4 + 2.5 + 2
    assert.equal(costOf('opus'), 13.4); // 0.4 + 4 + 5 + 4
  });

  it('prices each sub-agent at its own model and counts its output once', () => {
    insertSession('s', 'claude-opus-4-8', 99);
    db.prepare(
      `INSERT INTO agent_relationships
         (parent_session_id, child_agent_id, model, input_tokens_total, output_tokens_total,
          cache_read_total, cache_write_5m_total, cache_write_1h_total)
       VALUES ('s', 'agent-1', 'claude-haiku-5-5', 100000, 50000, 1000000, 0, 0)`,
    ).run();

    reapply();

    // Parent: 0.5 + 10 + 6.25 + (200000 - 50000) * $25/M = 3.75 → 20.5
    // Sub-agent: 0.01 + 0.025 + 0.01 → 0.045
    assert.equal(costOf('s'), 20.545);
  });

  it('leaves a correctly priced session at the same value', () => {
    insertSession('s', 'claude-opus-4-8', 21.75);
    reapply();
    assert.equal(costOf('s'), 21.75);
  });

  it('keeps the stored cost when the model is unknown', () => {
    insertSession('priced', 'some-other-model', 1.23);
    insertSession('unpriced', '<synthetic>', null);
    reapply();
    assert.equal(costOf('priced'), 1.23);
    assert.equal(costOf('unpriced'), null);
  });
});
