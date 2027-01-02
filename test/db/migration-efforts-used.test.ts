import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../../src/db/migrations.js';

function rowOf(db: Database.Database, id: string): unknown {
  return db.prepare('SELECT project_path, models_used, efforts_used FROM sessions WHERE id = ?').get(id);
}

describe('migration 021 — efforts used', () => {
  it('keeps existing sessions and leaves them at NULL', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    // Rewind to before migration 021, with a session already in place.
    db.exec('ALTER TABLE sessions DROP COLUMN efforts_used');
    db.prepare('DELETE FROM _migrations WHERE id = 21').run();
    db.prepare(`INSERT INTO sessions (id, project_path, started_at, models_used) VALUES ('old', '/tmp/p', '2026-01-01T00:00:00Z', '["claude-opus-5-6"]')`).run();

    runMigrations(db);

    assert.deepEqual(rowOf(db, 'old'), {
      project_path: '/tmp/p', models_used: '["claude-opus-5-6"]', efforts_used: null,
    });
    db.close();
  });

  it('is idempotent — re-running keeps stored levels', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.prepare(`INSERT INTO sessions (id, project_path, started_at, efforts_used) VALUES ('new', '/tmp/p', '2026-01-01T00:00:00Z', '["high"]')`).run();
    db.prepare('DELETE FROM _migrations WHERE id = 21').run();

    assert.doesNotThrow(() => runMigrations(db));

    assert.deepEqual(rowOf(db, 'new'), {
      project_path: '/tmp/p', models_used: null, efforts_used: '["high"]',
    });
    db.close();
  });
});
