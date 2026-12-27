import { describe, it, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getDb, closeDb } from '../../src/db/index.js';
import { getSession } from '../../src/db/queries/sessions.js';
import { importTranscript } from '../../src/ingestion/transcript-importer.js';
import { createApp } from '../../src/server/app.js';
import type { CacheTtlComparison, SessionDetailResponse } from '../../src/shared/types.js';

// A 1h main conversation with one 5m sub-agent.
const SESSION_ID = '9f5e3bfd-73b8-4421-9e78-e736180128b4';
const FIXTURES = join(import.meta.dirname, '../fixtures/subagent');

describe('Cache TTL route (GET /api/sessions/:id/cache-ttl)', () => {
  let tmpDir: string;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'session-cache-ttl-test-'));
    getDb(join(tmpDir, 'test.sqlite'));
    await importTranscript(copyFixture('main'));

    insertSession('sess-null-path', null);
    insertSession('sess-gone', join(tmpDir, 'does-not-exist.jsonl'));
    insertSession('sess-unreadable', tmpDir); // a directory: reading it fails with EISDIR

    app = createApp();
  });

  afterAll(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Copy the transcript and its sub-agent directory; returns the transcript's path. */
  function copyFixture(name: string): string {
    const dir = join(tmpDir, name);
    mkdirSync(dir);
    cpSync(join(FIXTURES, SESSION_ID), join(dir, SESSION_ID), { recursive: true });
    const transcript = join(dir, `${SESSION_ID}.jsonl`);
    cpSync(join(FIXTURES, `${SESSION_ID}.jsonl`), transcript);
    return transcript;
  }

  function insertSession(id: string, transcriptPath: string | null): void {
    getDb().prepare(`
      INSERT INTO sessions (id, project_path, model, status, started_at, transcript_path)
      VALUES (?, '/tmp', 'claude-opus-4-8', 'completed', '2026-05-01T00:00:00Z', ?)
    `).run(id, transcriptPath);
  }

  async function compare(id: string): Promise<CacheTtlComparison> {
    const res = await app.request(`/api/sessions/${id}/cache-ttl`);
    assert.equal(res.status, 200);
    return await res.json() as CacheTtlComparison;
  }

  function assertNoVerdict(body: CacheTtlComparison): void {
    assert.equal(body.status, 'unavailable');
    assert.equal(body.verdict, null);
    assert.equal(body.actual_cost, null);
    assert.equal(body.simulated_cost, null);
    assert.deepEqual(body.turns, []);
  }

  it('returns 404 for an unknown session', async () => {
    const res = await app.request('/api/sessions/nonexistent/cache-ttl');
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'Session not found' });
  });

  for (const [name, id] of [
    ['the session has no transcript path', 'sess-null-path'],
    ['the transcript file is gone', 'sess-gone'],
  ]) {
    it(`reports transcript_missing when ${name}`, async () => {
      const body = await compare(id);
      assertNoVerdict(body);
      assert.equal(body.reason, 'transcript_missing');
    });
  }

  it('returns 500, not transcript_missing, when the transcript exists but cannot be read', async () => {
    const res = await app.request('/api/sessions/sess-unreadable/cache-ttl');
    assert.equal(res.status, 500);
  });

  it('compares the billed session cost with the other TTL', async () => {
    const body = await compare(SESSION_ID);
    const detail = await (await app.request(`/api/sessions/${SESSION_ID}`)).json() as SessionDetailResponse;
    const budget = detail.token_budget!;

    assert.equal(body.status, 'ok');
    assert.equal(body.actual_ttl, '1h');
    assert.equal(body.mixed, false);

    assert.equal(body.actual_cost, budget.cost_total);
    assert.equal(body.actual_cost, getSession(SESSION_ID)!.cost_estimate_usd);
    assert.equal(budget.parent.cost!.toFixed(4), '0.8136');

    // The sub-agent was billed and stays as billed in both totals.
    assert.ok(body.agents_cost! > 0);
    assert.equal(body.agents_cost, budget.agents.cost);
    const simulatedParent = body.simulated_cost! - body.actual_cost! + budget.parent.cost!;
    assert.equal(simulatedParent.toFixed(4), '0.6342');
    assert.equal(body.verdict, 'switch');

    assert.deepEqual(body.turns.map((t) => t.marker), ['expired_both']);
  });

  it('writes nothing to the database or the transcript', async () => {
    const transcript = getSession(SESSION_ID)!.transcript_path!;
    const snapshot = () => ({
      sessions: getDb().prepare('SELECT * FROM sessions ORDER BY id').all(),
      events: getDb().prepare('SELECT * FROM events ORDER BY id').all(),
      agents: getDb().prepare('SELECT * FROM agent_relationships ORDER BY id').all(),
      transcript: readFileSync(transcript, 'utf8'),
    });

    const before = snapshot();
    assert.ok(before.events.length > 0 && before.agents.length > 0);
    await compare(SESSION_ID);
    assert.deepEqual(snapshot(), before);
  });

  it('reports totals_mismatch when the transcript grew after the import', async () => {
    const transcript = copyFixture('grown');
    await importTranscript(transcript, { force: true });
    assert.equal(getSession(SESSION_ID)!.transcript_path, transcript);
    assert.equal((await compare(SESSION_ID)).status, 'ok');

    appendFileSync(transcript, JSON.stringify({
      type: 'assistant',
      sessionId: SESSION_ID,
      uuid: 'uuid-appended',
      timestamp: '2027-01-01T00:00:00.000Z',
      message: {
        id: 'msg_appended',
        role: 'assistant',
        model: 'claude-opus-4-8',
        content: [{ type: 'text', text: 'more' }],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }) + '\n');

    const body = await compare(SESSION_ID);
    assertNoVerdict(body);
    assert.equal(body.reason, 'totals_mismatch');
  });
});
