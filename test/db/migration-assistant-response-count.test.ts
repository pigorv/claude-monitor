import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../../src/db/migrations.js';

function countOf(db: Database.Database, id: string): unknown {
  const row = db.prepare('SELECT assistant_response_count AS n FROM sessions WHERE id = ?').get(id) as { n: unknown };
  return row.n;
}

describe('migration 019 — assistant response count', () => {
  it('leaves sessions that were already imported at NULL, never 0', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    // Rewind to before migration 019, with a session already in place.
    db.exec('ALTER TABLE sessions DROP COLUMN assistant_response_count');
    db.prepare('DELETE FROM _migrations WHERE id = 19').run();
    db.prepare("INSERT INTO sessions (id, project_path, started_at) VALUES ('old', '/tmp/p', '2026-01-01T00:00:00Z')").run();

    runMigrations(db);

    assert.equal(countOf(db, 'old'), null);
    db.close();
  });

  it('is idempotent — re-running keeps stored counts', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.prepare("INSERT INTO sessions (id, project_path, started_at, assistant_response_count) VALUES ('new', '/tmp/p', '2026-01-01T00:00:00Z', 7)").run();
    db.prepare('DELETE FROM _migrations WHERE id = 19').run();

    assert.doesNotThrow(() => runMigrations(db));

    assert.equal(countOf(db, 'new'), 7);
    db.close();
  });
});
