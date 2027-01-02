import { describe, it, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getDb, closeDb } from '../../src/db/index.js';
import { createApp } from '../../src/server/app.js';
import type { SessionListResponse, SessionDetailResponse } from '../../src/shared/types.js';

function makeSession(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sess-1',
    project_path: '/home/user/myproject',
    project_name: 'myproject',
    model: 'claude-sonnet-4-20250514',
    source: 'startup',
    status: 'completed',
    started_at: '2026-01-15T10:00:00Z',
    ended_at: '2026-01-15T10:30:00Z',
    duration_ms: 1800000,
    total_input_tokens: 5000,
    total_output_tokens: 3000,
    total_cache_read_tokens: 1000,
    total_cache_write_tokens: 500,
    peak_context_pct: 0.45,
    compaction_count: 1,
    tool_call_count: 10,
    subagent_count: 2,
    summary: 'Implemented feature X',
    end_reason: 'user_exit',
    transcript_path: '/tmp/transcript.jsonl',
    metadata: null,
    cost_estimate_usd: 0.06,
    ...overrides,
  };
}

describe('Sessions routes', () => {
  let tmpDir: string;
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'sessions-test-'));
    const dbPath = join(tmpDir, 'test.sqlite');
    const db = getDb(dbPath);

    // Insert test sessions
    const insertSession = db.prepare(`
      INSERT INTO sessions (
        id, project_path, project_name, model, source, status, started_at, ended_at,
        duration_ms, total_input_tokens, total_output_tokens, total_cache_read_tokens,
        total_cache_write_tokens, peak_context_pct, compaction_count, tool_call_count,
        subagent_count, summary, end_reason, transcript_path, metadata, cost_estimate_usd
      ) VALUES (
        @id, @project_path, @project_name, @model, @source, @status, @started_at, @ended_at,
        @duration_ms, @total_input_tokens, @total_output_tokens, @total_cache_read_tokens,
        @total_cache_write_tokens, @peak_context_pct, @compaction_count, @tool_call_count,
        @subagent_count, @summary, @end_reason, @transcript_path, @metadata, @cost_estimate_usd
      )
    `);

    insertSession.run(makeSession());
    insertSession.run(makeSession({
      id: 'sess-2',
      project_name: 'other-project',
      project_path: '/home/user/other-project',
      model: 'claude-opus-4-20250514',
      status: 'running',
      started_at: '2026-01-16T10:00:00Z',
      summary: 'Debugging issue Y',
      cost_estimate_usd: 0.3,
    }));
    insertSession.run(makeSession({
      id: 'sess-3',
      status: 'imported',
      started_at: '2026-01-14T08:00:00Z',
      model: 'claude-sonnet-4-20250514',
      summary: 'Quick fix',
    }));

    // Insert events for sess-1
    const insertEvent = db.prepare(`
      INSERT INTO events (
        session_id, event_type, event_source, tool_name, timestamp, sequence_num,
        input_tokens, output_tokens, cache_read_tokens, context_pct, duration_ms,
        input_data
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    insertEvent.run('sess-1', 'tool_call_start', 'transcript_import', 'Read', '2026-01-15T10:01:00Z', 1, 100, 50, 10, 0.1, 200, '{"file_path":"/src/main.ts"}');
    insertEvent.run('sess-1', 'tool_call_start', 'transcript_import', 'Write', '2026-01-15T10:02:00Z', 2, 200, 100, 20, 0.2, 300, '{"file_path":"/src/output.ts"}');
    insertEvent.run('sess-1', 'compaction', 'transcript_import', null, '2026-01-15T10:05:00Z', 3, 500, 200, 50, 0.5, null, null);

    // A sub-agent event for sess-1 (has agent_id). The Timeline list defaults to
    // parent-only when a session has sub-agents, so the tab badge (event_count)
    // must exclude this row.
    db.prepare(`
      INSERT INTO events (
        session_id, agent_id, event_type, event_source, tool_name, timestamp, sequence_num
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run('sess-1', 'agent-abc', 'tool_call_start', 'transcript_import', 'Grep', '2026-01-15T10:03:00Z', 4);

    // Insert agent relationship for sess-1
    db.prepare(`
      INSERT INTO agent_relationships (
        parent_session_id, child_agent_id, status, tool_call_count
      ) VALUES (?, ?, ?, ?)
    `).run('sess-1', 'agent-abc', 'completed', 5);

    app = createApp();
  });

  afterAll(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // ── GET /api/sessions ──

  it('returns correct list shape', async () => {
    const res = await app.request('/api/sessions');
    assert.equal(res.status, 200);
    const body: SessionListResponse = await res.json();
    assert.ok(Array.isArray(body.sessions));
    assert.equal(typeof body.total, 'number');
    assert.equal(typeof body.limit, 'number');
    assert.equal(typeof body.offset, 'number');
    assert.equal(body.total, 3);
    assert.equal(body.sessions.length, 3);
  });

  it('session summaries have correct fields', async () => {
    const res = await app.request('/api/sessions');
    const body: SessionListResponse = await res.json();
    const s = body.sessions.find((s) => s.id === 'sess-1')!;
    assert.ok(s);
    assert.equal(s.project_name, 'myproject');
    assert.equal(s.model, 'claude-sonnet-4-20250514');
    assert.equal(s.status, 'completed');
    assert.equal(s.duration_ms, 1800000);
    assert.equal(s.summary, 'Implemented feature X');
    assert.equal(typeof s.peak_tokens, 'number');
    assert.ok(s.peak_tokens >= 550);
  });

  it('filters by status', async () => {
    const res = await app.request('/api/sessions?status=running');
    const body: SessionListResponse = await res.json();
    assert.equal(body.total, 1);
    assert.equal(body.sessions[0].id, 'sess-2');
  });

  it('filters by model', async () => {
    const res = await app.request('/api/sessions?model=opus');
    const body: SessionListResponse = await res.json();
    assert.equal(body.total, 1);
    assert.equal(body.sessions[0].id, 'sess-2');
  });

  it('filters by project', async () => {
    const res = await app.request('/api/sessions?project=other-project');
    const body: SessionListResponse = await res.json();
    assert.equal(body.total, 1);
    assert.equal(body.sessions[0].id, 'sess-2');
  });

  it('filters by date range (since/until)', async () => {
    const res = await app.request('/api/sessions?since=2026-01-15T00:00:00Z&until=2026-01-15T23:59:59Z');
    const body: SessionListResponse = await res.json();
    assert.equal(body.total, 1);
    assert.equal(body.sessions[0].id, 'sess-1');
  });

  it('respects limit and offset', async () => {
    const res = await app.request('/api/sessions?limit=1&offset=0');
    const body: SessionListResponse = await res.json();
    assert.equal(body.sessions.length, 1);
    assert.equal(body.total, 3);
    assert.equal(body.limit, 1);
    assert.equal(body.offset, 0);

    const res2 = await app.request('/api/sessions?limit=1&offset=1');
    const body2: SessionListResponse = await res2.json();
    assert.equal(body2.sessions.length, 1);
    assert.notEqual(body2.sessions[0].id, body.sessions[0].id);
  });

  it('defaults null fields in summaries', async () => {
    // Insert a session with many null fields
    const db = getDb();
    db.prepare(`
      INSERT INTO sessions (id, project_path, status, started_at, total_input_tokens, total_output_tokens,
        total_cache_read_tokens, total_cache_write_tokens, compaction_count, tool_call_count, subagent_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('sess-null', '/tmp', 'running', '2026-01-17T00:00:00Z', 0, 0, 0, 0, 0, 0, 0);

    const res = await app.request('/api/sessions?status=running&sort=started_at&order=desc');
    const body: SessionListResponse = await res.json();
    const s = body.sessions.find((s) => s.id === 'sess-null')!;
    assert.ok(s);
    assert.equal(s.project_name, 'unknown');
    assert.equal(s.model, 'unknown');
    assert.equal(s.duration_ms, 0);
    assert.equal(s.peak_context_pct, 0);
    assert.equal(s.summary, '');

    // Clean up
    db.prepare('DELETE FROM sessions WHERE id = ?').run('sess-null');
  });

  // ── GET /api/sessions/:id ──

  it('returns full session detail', async () => {
    const res = await app.request('/api/sessions/sess-1');
    assert.equal(res.status, 200);
    const body: SessionDetailResponse = await res.json();

    // Session object
    assert.equal(body.session.id, 'sess-1');
    assert.equal(body.session.project_name, 'myproject');

    // Token timeline
    assert.ok(Array.isArray(body.token_timeline));
    assert.ok(body.token_timeline.length > 0);
    assert.equal(typeof body.token_timeline[0].input_tokens, 'number');
    assert.equal(typeof body.token_timeline[0].context_pct, 'number');

    // Agents
    assert.ok(Array.isArray(body.agents));
    assert.equal(body.agents.length, 1);
    assert.equal(body.agents[0].child_agent_id, 'agent-abc');

    // Stats
    assert.ok(Array.isArray(body.stats.unique_tools));
    assert.ok(body.stats.unique_tools.includes('Read'));
    assert.ok(body.stats.unique_tools.includes('Write'));
    assert.equal(typeof body.stats.tool_frequency, 'object');
    assert.equal(body.stats.tool_frequency['Read'], 1);
    assert.equal(typeof body.stats.avg_tool_duration_ms, 'number');
    assert.ok(Array.isArray(body.stats.files_read));
    assert.ok(Array.isArray(body.stats.files_written));
  });

  it('returns 404 for unknown session', async () => {
    const res = await app.request('/api/sessions/nonexistent');
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error, 'Session not found');
  });

  it('returns empty token_timeline for session with no events', async () => {
    const res = await app.request('/api/sessions/sess-3');
    assert.equal(res.status, 200);
    const body: SessionDetailResponse = await res.json();
    assert.equal(body.token_timeline.length, 0);
    assert.equal(body.agents.length, 0);
  });

  // ── Cost estimation ──

  it('serves the stored cost_estimate_usd', async () => {
    const res = await app.request('/api/sessions');
    const body: SessionListResponse = await res.json();
    const sonnet = body.sessions.find((s) => s.id === 'sess-1')!;
    const opus = body.sessions.find((s) => s.id === 'sess-2')!;

    // Stored value seeded on sess-1
    assert.equal(typeof sonnet.cost_estimate_usd, 'number');
    assert.equal(sonnet.cost_estimate_usd, 0.06);

    // Stored value seeded on sess-2
    assert.equal(typeof opus.cost_estimate_usd, 'number');
    assert.equal(opus.cost_estimate_usd, 0.3);
  });

  it('cost_estimate_usd is undefined when not stored', async () => {
    const db = getDb();
    db.prepare(`
      INSERT INTO sessions (id, project_path, status, started_at, model,
        total_input_tokens, total_output_tokens, total_cache_read_tokens,
        total_cache_write_tokens, compaction_count, tool_call_count, subagent_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('sess-unknown-model', '/tmp', 'completed', '2026-01-18T00:00:00Z', 'gpt-4o', 1000, 500, 0, 0, 0, 0, 0);

    const res = await app.request('/api/sessions');
    const body: SessionListResponse = await res.json();
    const s = body.sessions.find((s) => s.id === 'sess-unknown-model')!;
    assert.ok(s);
    assert.equal(s.cost_estimate_usd, undefined);

    db.prepare('DELETE FROM sessions WHERE id = ?').run('sess-unknown-model');
  });

  // ── Mini timeline / sparkline data ──

  it('includes mini_timeline in session summaries', async () => {
    const res = await app.request('/api/sessions');
    const body: SessionListResponse = await res.json();
    const s = body.sessions.find((s) => s.id === 'sess-1')!;
    assert.ok(Array.isArray(s.mini_timeline));
    // sess-1 has 3 events with context_pct values
    assert.ok(s.mini_timeline.length > 0);
    for (const point of s.mini_timeline) {
      assert.equal(typeof point.context_pct, 'number');
      assert.equal(typeof point.is_compaction, 'boolean');
    }
  });

  it('mini_timeline marks compaction events', async () => {
    const res = await app.request('/api/sessions');
    const body: SessionListResponse = await res.json();
    const s = body.sessions.find((s) => s.id === 'sess-1')!;
    const compactions = s.mini_timeline.filter((p) => p.is_compaction);
    assert.ok(compactions.length >= 1);
  });

  // ── Search (q parameter) ──

  it('filters by search query on project_name', async () => {
    const res = await app.request('/api/sessions?q=myproject');
    const body: SessionListResponse = await res.json();
    assert.ok(body.sessions.some((s) => s.project_name === 'myproject'));
    assert.ok(!body.sessions.some((s) => s.project_name === 'other-project'));
  });

  it('filters by search query on summary', async () => {
    const res = await app.request('/api/sessions?q=Debugging');
    const body: SessionListResponse = await res.json();
    assert.equal(body.total, 1);
    assert.equal(body.sessions[0].id, 'sess-2');
  });

  it('search query is case-insensitive via LIKE', async () => {
    const res = await app.request('/api/sessions?q=quick');
    const body: SessionListResponse = await res.json();
    assert.equal(body.total, 1);
    assert.equal(body.sessions[0].id, 'sess-3');
  });

  it('search returns empty for no matches', async () => {
    const res = await app.request('/api/sessions?q=nonexistent-xyzzy');
    const body: SessionListResponse = await res.json();
    assert.equal(body.total, 0);
    assert.equal(body.sessions.length, 0);
  });

  it('matches by message content and returns a highlighted message_match (issue #67)', async () => {
    // A token that appears only inside a user message, never in any metadata.
    const db = getDb();
    db.prepare(
      "INSERT INTO sessions (id, project_path, project_name, model, source, status, started_at) VALUES (?,?,?,?,?,?,?)",
    ).run('sess-fts', '/home/user/ftsproj', 'ftsproj', 'claude-sonnet-4-20250514', 'startup', 'completed', '2026-02-01T00:00:00Z');
    db.prepare(
      'INSERT INTO events (session_id, event_type, event_source, timestamp, sequence_num, input_data) VALUES (?,?,?,?,?,?)',
    ).run('sess-fts', 'user_message', 'transcript_import', '2026-02-01T00:01:00Z', 1, 'lets discuss the pumpernickel migration plan');

    const res = await app.request('/api/sessions?q=pumpernickel');
    const body: SessionListResponse = await res.json();
    assert.equal(body.total, 1, 'only the session whose message contains the token');
    assert.equal(body.sessions[0].id, 'sess-fts');
    const mm = body.sessions[0].message_match;
    assert.ok(mm, 'message_match should be present for a content hit');
    assert.equal(mm!.role, 'user');
    assert.ok(mm!.snippet.includes('pumpernickel'), 'snippet contains the matched token');
  });

  it('omits message_match when there is no active query', async () => {
    const res = await app.request('/api/sessions');
    const body: SessionListResponse = await res.json();
    for (const s of body.sessions) {
      assert.equal(s.message_match, undefined);
    }
  });

  // ── Compaction details in session detail ──

  it('session detail includes compaction_details', async () => {
    const res = await app.request('/api/sessions/sess-1');
    assert.equal(res.status, 200);
    const body: SessionDetailResponse = await res.json();
    assert.ok(Array.isArray(body.compaction_details));
    assert.equal(body.compaction_details.length, 1);
    const detail = body.compaction_details[0];
    assert.equal(typeof detail.event_id, 'number');
    assert.equal(typeof detail.timestamp, 'string');
    assert.equal(typeof detail.tokens_before, 'number');
    assert.equal(typeof detail.tokens_after, 'number');
    assert.ok(detail.trigger === 'auto' || detail.trigger === 'manual');
    assert.ok(Array.isArray(detail.likely_dropped));
  });

  // ── Agent internal tool calls ──

  it('session detail includes internal_tool_calls on agents', async () => {
    // Add agent events with tools
    const db = getDb();
    db.prepare(`
      INSERT INTO events (session_id, event_type, event_source, tool_name, timestamp,
        sequence_num, agent_id, duration_ms, input_data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('sess-1', 'tool_call_start', 'transcript_import', 'Read', '2026-01-15T10:03:00Z', 4,
      'agent-abc', 150, '{"file_path":"/src/utils.ts"}');

    const res = await app.request('/api/sessions/sess-1');
    const body: SessionDetailResponse = await res.json();
    const agent = body.agents.find((a) => a.child_agent_id === 'agent-abc')!;
    assert.ok(agent);
    assert.ok(Array.isArray(agent.internal_tool_calls));
    assert.ok(agent.internal_tool_calls.length >= 1);
    const toolCall = agent.internal_tool_calls.find((tc) => tc.file_path === '/src/utils.ts')!;
    assert.ok(toolCall);
    assert.equal(toolCall.tool_name, 'Read');
    assert.equal(toolCall.duration_ms, 150);
  });

  // ── Event count in session detail ──

  it('session detail includes event_count', async () => {
    const res = await app.request('/api/sessions/sess-1');
    const body: SessionDetailResponse = await res.json();
    assert.equal(typeof body.event_count, 'number');
    assert.ok(body.event_count >= 3); // We inserted at least 3 events
  });

  it('event_count excludes sub-agent events when the session has sub-agents', async () => {
    // sess-1 has 3 parent events + 1 sub-agent event + an agent relationship,
    // so the badge must report the parent-only count (3), matching the Timeline's
    // default landing view.
    const res = await app.request('/api/sessions/sess-1');
    const body: SessionDetailResponse = await res.json();
    assert.equal(body.event_count, 3);
  });
});

// ── Sessions route: corrupt invocations/started_with JSON ────────────

describe('Sessions route: corrupt JSON in pill columns', () => {
  let tmpDir: string;
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'corrupt-pills-'));
    const db = getDb(join(tmpDir, 'test.sqlite'));
    db.prepare(`
      INSERT INTO sessions (
        id, project_path, status, started_at,
        total_input_tokens, total_output_tokens,
        total_cache_read_tokens, total_cache_write_tokens,
        compaction_count, tool_call_count, subagent_count,
        invocations, started_with
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'corrupt-pills-1', '/tmp/p', 'imported', '2026-03-12T10:00:00.000Z',
      0, 0, 0, 0, 0, 0, 0,
      'this is {not valid json',
      '{"type": "command", "name":',
    );
    app = createApp();
  });

  afterAll(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('list endpoint returns 200 and omits both fields when JSON is malformed', async () => {
    const res = await app.request('/api/sessions');
    assert.equal(res.status, 200);
    const body: SessionListResponse = await res.json();
    const s = body.sessions.find((row) => row.id === 'corrupt-pills-1');
    assert.ok(s, 'session should still appear in list');
    assert.equal(s.invocations, undefined);
    assert.equal(s.started_with, undefined);
  });

  it('detail endpoint returns 200 when both fields are malformed', async () => {
    const res = await app.request('/api/sessions/corrupt-pills-1');
    assert.equal(res.status, 200);
    const body: SessionDetailResponse = await res.json();
    assert.equal(body.session.id, 'corrupt-pills-1');
    // Detail endpoint returns the raw Session row (no pill parsing). The
    // resilience guarantee is "doesn't crash"; the list endpoint is the one
    // that asserts the parsed shape is undefined for corrupt JSON.
    assert.equal(body.session.invocations, 'this is {not valid json');
    assert.equal(body.session.started_with, '{"type": "command", "name":');
  });
});

// ── efforts_used in the list and detail responses ───────────────────

describe('efforts_used in session list and detail', () => {
  const MODELS_RAW = '["claude-opus-5-6"]';
  let tmpDir: string;
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'efforts-used-'));
    const db = getDb(join(tmpDir, 'test.sqlite'));
    const insert = db.prepare(`
      INSERT INTO sessions (id, project_path, status, started_at, models_used, efforts_used)
      VALUES (?, '/tmp/p', 'imported', '2026-03-12T10:00:00.000Z', ?, ?)
    `);
    insert.run('with-efforts', MODELS_RAW, '["high","xhigh"]');
    insert.run('no-efforts', MODELS_RAW, null);
    insert.run('empty-efforts', MODELS_RAW, '[]');
    insert.run('corrupt-efforts', MODELS_RAW, '["high"');
    app = createApp();
  });

  afterAll(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function fetchBoth(id: string) {
    const listRes = await app.request('/api/sessions');
    assert.equal(listRes.status, 200);
    const list: SessionListResponse = await listRes.json();
    const summary = list.sessions.find((s) => s.id === id);
    assert.ok(summary);

    const detailRes = await app.request(`/api/sessions/${id}`);
    assert.equal(detailRes.status, 200);
    const detail: SessionDetailResponse = await detailRes.json();
    return { summary, session: detail.session };
  }

  it('returns a string array in both responses when levels are stored', async () => {
    const { summary, session } = await fetchBoth('with-efforts');
    assert.deepEqual(summary.efforts_used, ['high', 'xhigh']);
    assert.deepEqual(session.efforts_used, ['high', 'xhigh']);
  });

  for (const id of ['no-efforts', 'empty-efforts', 'corrupt-efforts']) {
    it(`leaves the key out of both responses for ${id}`, async () => {
      const { summary, session } = await fetchBoth(id);
      assert.equal('efforts_used' in summary, false);
      assert.equal('efforts_used' in session, false);
    });
  }

  it('keeps models_used in the detail response as the raw JSON string', async () => {
    const { session } = await fetchBoth('with-efforts');
    assert.equal(session.models_used, MODELS_RAW);
  });
});

// ── token_budget in session detail ───────────────────────────────────

describe('token_budget in session detail', () => {
  let tmpDir: string;
  let app: ReturnType<typeof createApp>;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'token-budget-'));
    const db = getDb(join(tmpDir, 'test.sqlite'));

    const insertSession = db.prepare(`
      INSERT INTO sessions (
        id, project_path, project_name, model, source, status, started_at,
        total_input_tokens, total_output_tokens, total_cache_read_tokens,
        total_cache_write_tokens, total_input_tokens_billed,
        total_cache_write_5m_tokens, total_cache_write_1h_tokens,
        peak_context_pct, compaction_count, tool_call_count, subagent_count
      ) VALUES (
        @id, @project_path, @project_name, @model, @source, @status, @started_at,
        @total_input_tokens, @total_output_tokens, @total_cache_read_tokens,
        @total_cache_write_tokens, @total_input_tokens_billed,
        @total_cache_write_5m_tokens, @total_cache_write_1h_tokens,
        @peak_context_pct, @compaction_count, @tool_call_count, @subagent_count
      )
    `);

    // "Full" session: resolvable model, all token columns populated, plus one
    // sub-agent whose output is folded into total_output_tokens (de-inflation).
    insertSession.run({
      id: 'tb-full',
      project_path: '/home/user/tbproj',
      project_name: 'tbproj',
      model: 'claude-sonnet-4-6',
      source: 'startup',
      status: 'completed',
      started_at: '2026-04-01T00:00:00Z',
      total_input_tokens: 10000,
      // parent-only output 4000 + agent output 1000 (import-time inflation)
      total_output_tokens: 5000,
      total_cache_read_tokens: 50000,
      total_cache_write_tokens: 8000,
      total_input_tokens_billed: 10000,
      total_cache_write_5m_tokens: 5000,
      total_cache_write_1h_tokens: 3000,
      peak_context_pct: 0.62,
      compaction_count: 0,
      tool_call_count: 3,
      subagent_count: 1,
    });

    db.prepare(`
      INSERT INTO agent_relationships (
        parent_session_id, child_agent_id, model,
        input_tokens_total, output_tokens_total, cache_read_total,
        cache_write_5m_total, cache_write_1h_total, status, tool_call_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('tb-full', 'agent-tb-1', 'claude-haiku-4-5', 2000, 1000, 1000, 500, 0, 'completed', 4);

    // "Zero-token" session: all token columns 0, resolvable model.
    insertSession.run({
      id: 'tb-zero',
      project_path: '/home/user/tbproj',
      project_name: 'tbproj',
      model: 'claude-sonnet-4-6',
      source: 'startup',
      status: 'completed',
      started_at: '2026-04-02T00:00:00Z',
      total_input_tokens: 0,
      total_output_tokens: 0,
      total_cache_read_tokens: 0,
      total_cache_write_tokens: 0,
      total_input_tokens_billed: 0,
      total_cache_write_5m_tokens: 0,
      total_cache_write_1h_tokens: 0,
      peak_context_pct: 0,
      compaction_count: 0,
      tool_call_count: 0,
      subagent_count: 0,
    });

    // "Unresolvable model" session: real token counts, but model has no pricing.
    insertSession.run({
      id: 'tb-unresolvable',
      project_path: '/home/user/tbproj',
      project_name: 'tbproj',
      model: 'gpt-4o',
      source: 'startup',
      status: 'completed',
      started_at: '2026-04-03T00:00:00Z',
      total_input_tokens: 1000,
      total_output_tokens: 2000,
      total_cache_read_tokens: 3000,
      total_cache_write_tokens: 4000,
      total_input_tokens_billed: 1000,
      total_cache_write_5m_tokens: 2500,
      total_cache_write_1h_tokens: 1500,
      peak_context_pct: 0.5,
      compaction_count: 0,
      tool_call_count: 0,
      subagent_count: 0,
    });

    app = createApp();
  });

  afterAll(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('asserts all token_budget invariants on a fully-populated session', async () => {
    const res = await app.request('/api/sessions/tb-full');
    assert.equal(res.status, 200);
    const body: SessionDetailResponse = await res.json();
    const tb = body.token_budget;
    assert.ok(tb, 'token_budget present');

    // Behavior #2: by_type has exactly 5 entries in fixed order.
    assert.equal(tb.by_type.length, 5);
    assert.deepEqual(
      tb.by_type.map((b) => b.type),
      ['input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h'],
    );
    for (const b of tb.by_type) {
      assert.equal(typeof b.tokens, 'number');
      assert.equal(typeof b.cost, 'number');
    }

    // This fixture resolves to a known price, so every cost field is a number.
    assert.notEqual(tb.cost_total, null);
    assert.notEqual(tb.parent.cost, null);
    assert.notEqual(tb.agents.cost, null);
    const costTotal = tb.cost_total!;
    const parentCost = tb.parent.cost!;
    const agentsCost = tb.agents.cost!;

    // Behavior #3: parent.cost + agents.cost == cost_total (within 1e-6).
    assert.ok(Math.abs(parentCost + agentsCost - costTotal) < 1e-6);

    // Behavior #4: cost_total == sum(by_type.cost) (within 1e-6).
    const byTypeCost = tb.by_type.reduce((s, b) => s + (b.cost ?? 0), 0);
    assert.ok(Math.abs(costTotal - byTypeCost) < 1e-6);

    // Behavior #5: sum(by_type.tokens) == billed_tokens (exact integers).
    const byTypeTokens = tb.by_type.reduce((s, b) => s + b.tokens, 0);
    assert.equal(byTypeTokens, tb.billed_tokens);

    // Behavior #6: parent.tokens + agents.tokens == billed_tokens; agents.runs
    // == inserted agent_relationships row count (1); de-inflation exercised.
    assert.equal(tb.parent.tokens + tb.agents.tokens, tb.billed_tokens);
    assert.equal(tb.agents.runs, 1);
    // Expected billed tokens:
    //   parent: input 10000 + cache_read 50000 + cw5m 5000 + cw1h 3000
    //           + residual cache-write (8000-5000-3000=0)
    //           + output (5000 - mergedAgentOutput 1000 = 4000) = 72000
    //   agent:  input 2000 + cache_read 1000 + cw5m 500 + cw1h 0 + output 1000 = 4500
    assert.equal(tb.parent.tokens, 72000);
    assert.equal(tb.agents.tokens, 4500);
    assert.equal(tb.billed_tokens, 76500);
    // output by_type combines de-inflated parent (4000) + agent (1000) = 5000.
    const outputBucket = tb.by_type.find((b) => b.type === 'output')!;
    assert.equal(outputBucket.tokens, 5000);

    // Costs are real (> 0) for the resolvable case.
    assert.ok(costTotal > 0);
    assert.ok(parentCost > 0);
    assert.ok(agentsCost > 0);

    // Behavior #7: context_peak fields.
    assert.equal(tb.context_peak.pct, 0.62);
    assert.equal(typeof tb.context_peak.peak_tokens, 'number');
    assert.equal(typeof tb.context_peak.max_tokens, 'number');
    assert.ok(tb.context_peak.max_tokens > 0);

    // Behavior #8: parent.pct + agents.pct == 100 when billed_tokens > 0.
    assert.equal(tb.parent.pct + tb.agents.pct, 100);
  });

  it('zero-token session yields pct 0 and no NaN', async () => {
    const res = await app.request('/api/sessions/tb-zero');
    assert.equal(res.status, 200);
    const body: SessionDetailResponse = await res.json();
    const tb = body.token_budget;

    assert.equal(tb.billed_tokens, 0);
    assert.equal(tb.cost_total, 0);
    assert.equal(tb.parent.pct, 0);
    assert.equal(tb.agents.pct, 0);

    // No field is NaN (cost fields are a real 0 here, never null, since the
    // model resolves; `?? 0` only keeps the NaN check well-typed).
    assert.ok(!Number.isNaN(tb.billed_tokens));
    assert.ok(!Number.isNaN(tb.cost_total ?? 0));
    assert.ok(!Number.isNaN(tb.parent.tokens));
    assert.ok(!Number.isNaN(tb.parent.cost ?? 0));
    assert.ok(!Number.isNaN(tb.parent.pct));
    assert.ok(!Number.isNaN(tb.agents.tokens));
    assert.ok(!Number.isNaN(tb.agents.cost ?? 0));
    assert.ok(!Number.isNaN(tb.agents.pct));
    for (const b of tb.by_type) {
      assert.ok(!Number.isNaN(b.tokens));
      assert.ok(!Number.isNaN(b.cost ?? 0));
    }
  });

  it('unresolvable model yields null cost with real token counts and 200', async () => {
    const res = await app.request('/api/sessions/tb-unresolvable');
    assert.equal(res.status, 200);
    const body: SessionDetailResponse = await res.json();
    const tb = body.token_budget;

    // Behavior #9: with no priceable model, all cost fields are null (mirroring
    // the list endpoint's undefined `cost_estimate_usd`); token counts stay real.
    assert.equal(tb.cost_total, null);
    assert.equal(tb.parent.cost, null);
    assert.equal(tb.agents.cost, null);
    for (const b of tb.by_type) {
      assert.equal(b.cost, null);
    }

    // Real token counts: input 1000 + cache_read 3000 + cw5m 2500 + cw1h 1500
    //   + residual cache-write (4000-2500-1500=0) + output 2000 = 10000.
    assert.equal(tb.billed_tokens, 10000);
    assert.ok(tb.billed_tokens > 0);
  });
});

// ── transcript_exists in session detail ──────────────────────────────

describe('transcript_exists in session detail', () => {
  let tmpDir: string;
  let app: ReturnType<typeof createApp>;
  let realTranscript: string;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'transcript-exists-'));
    const db = getDb(join(tmpDir, 'test.sqlite'));

    // A transcript file that actually exists on disk.
    realTranscript = join(tmpDir, 'real-transcript.jsonl');
    writeFileSync(realTranscript, '{"type":"user"}\n');

    const insertSession = db.prepare(`
      INSERT INTO sessions (
        id, project_path, status, started_at,
        total_input_tokens, total_output_tokens,
        total_cache_read_tokens, total_cache_write_tokens,
        compaction_count, tool_call_count, subagent_count, transcript_path
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // transcript_path points at an existing file.
    insertSession.run('te-present', '/tmp/p', 'completed', '2026-05-01T00:00:00Z',
      0, 0, 0, 0, 0, 0, 0, realTranscript);
    // transcript_path points at a missing file.
    insertSession.run('te-missing', '/tmp/p', 'completed', '2026-05-02T00:00:00Z',
      0, 0, 0, 0, 0, 0, 0, join(tmpDir, 'does-not-exist.jsonl'));
    // transcript_path is NULL.
    insertSession.run('te-null', '/tmp/p', 'completed', '2026-05-03T00:00:00Z',
      0, 0, 0, 0, 0, 0, 0, null);

    app = createApp();
  });

  afterAll(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('is true when transcript_path exists on disk', async () => {
    const res = await app.request('/api/sessions/te-present');
    assert.equal(res.status, 200);
    const body: SessionDetailResponse = await res.json();
    assert.equal(body.transcript_exists, true);
  });

  it('is false when transcript_path points at a missing file', async () => {
    const res = await app.request('/api/sessions/te-missing');
    assert.equal(res.status, 200);
    const body: SessionDetailResponse = await res.json();
    assert.equal(body.transcript_exists, false);
  });

  it('is false when transcript_path is NULL', async () => {
    const res = await app.request('/api/sessions/te-null');
    assert.equal(res.status, 200);
    const body: SessionDetailResponse = await res.json();
    assert.equal(body.transcript_exists, false);
  });

  it('list endpoint does not compute transcript_exists (Behavior #7)', async () => {
    // The list handler is unchanged: it never touches the filesystem to check
    // transcript existence, so no summary carries a transcript_exists field.
    const res = await app.request('/api/sessions');
    assert.equal(res.status, 200);
    const body: SessionListResponse = await res.json();
    assert.ok(body.sessions.length > 0);
    for (const s of body.sessions) {
      assert.equal((s as Record<string, unknown>).transcript_exists, undefined);
    }
  });
});

// ── active_from / active_to (activity range) ─────────────────────────

describe('GET /api/sessions: active_from / active_to', () => {
  let tmpDir: string;
  let app: ReturnType<typeof createApp>;
  const FROM = '2026-12-14T00:00:00.000Z';
  const TO = '2026-12-15T00:00:00.000Z';
  const range = `active_from=${encodeURIComponent(FROM)}&active_to=${encodeURIComponent(TO)}`;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'active-range-'));
    const db = getDb(join(tmpDir, 'test.sqlite'));
    const insertSession = db.prepare(`
      INSERT INTO sessions (
        id, project_path, project_name, status, started_at, ended_at, summary,
        total_input_tokens, total_output_tokens, total_cache_read_tokens,
        total_cache_write_tokens, compaction_count, tool_call_count, subagent_count
      ) VALUES (?, ?, ?, 'completed', ?, ?, ?, 0, 0, 0, 0, 0, 0, 0)
    `);
    const insertEvent = db.prepare(
      'INSERT INTO events (session_id, event_type, event_source, timestamp, sequence_num, input_data) VALUES (?,?,?,?,?,?)',
    );

    // In range on the 14th, plus one event after the range.
    insertSession.run('ar-in', '/p/alpha', 'alpha', '2026-12-13T22:00:00.000Z', '2026-12-15T02:00:00.000Z', 'refactor parser');
    insertEvent.run('ar-in', 'tool_call_start', 'transcript_import', '2026-12-14T05:00:00.000Z', 1, null);
    insertEvent.run('ar-in', 'tool_call_start', 'transcript_import', '2026-12-14T20:30:00.000Z', 2, null);
    insertEvent.run('ar-in', 'tool_call_start', 'transcript_import', '2026-12-15T01:00:00.000Z', 3, null);

    // Start→end span covers the range, but no event falls inside it.
    insertSession.run('ar-span', '/p/alpha', 'alpha', '2026-12-13T10:00:00.000Z', '2026-12-16T10:00:00.000Z', 'refactor parser');
    insertEvent.run('ar-span', 'tool_call_start', 'transcript_import', '2026-12-13T10:05:00.000Z', 1, null);
    insertEvent.run('ar-span', 'tool_call_start', 'transcript_import', '2026-12-16T09:55:00.000Z', 2, null);

    // Only event sits exactly on active_to — excluded by the half-open bound.
    insertSession.run('ar-edge', '/p/alpha', 'alpha', '2026-12-14T23:00:00.000Z', '2026-12-15T00:10:00.000Z', 'refactor parser');
    insertEvent.run('ar-edge', 'tool_call_start', 'transcript_import', TO, 1, null);

    // In range, same project, but neither metadata nor content matches the query.
    insertSession.run('ar-noq', '/p/alpha', 'alpha', '2026-12-14T08:00:00.000Z', '2026-12-14T09:00:00.000Z', 'unrelated work');
    insertEvent.run('ar-noq', 'tool_call_start', 'transcript_import', '2026-12-14T08:10:00.000Z', 1, null);

    // In range, matches the query only via message content (FTS path).
    insertSession.run('ar-content', '/p/alpha', 'alpha', '2026-12-14T11:00:00.000Z', '2026-12-14T12:00:00.000Z', 'misc');
    insertEvent.run('ar-content', 'user_message', 'transcript_import', '2026-12-14T11:05:00.000Z', 1, JSON.stringify({ text: 'please refactor the loader' }));

    // In range and matches the query, but in another project.
    insertSession.run('ar-beta', '/p/beta', 'beta', '2026-12-14T13:00:00.000Z', '2026-12-14T14:00:00.000Z', 'refactor parser');
    insertEvent.run('ar-beta', 'tool_call_start', 'transcript_import', '2026-12-14T13:10:00.000Z', 1, null);

    // Entirely outside the range.
    insertSession.run('ar-old', '/p/alpha', 'alpha', '2026-12-01T10:00:00.000Z', '2026-12-01T11:00:00.000Z', 'refactor parser');
    insertEvent.run('ar-old', 'tool_call_start', 'transcript_import', '2026-12-01T10:10:00.000Z', 1, null);

    app = createApp();
  });

  afterAll(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns only sessions with an in-range event, each with last_active_in_range', async () => {
    const res = await app.request(`/api/sessions?${range}`);
    assert.equal(res.status, 200);
    const body: SessionListResponse = await res.json();
    const ids = body.sessions.map((s) => s.id).sort();
    assert.deepEqual(ids, ['ar-beta', 'ar-content', 'ar-in', 'ar-noq']);
    assert.equal(body.total, 4);
    const inRow = body.sessions.find((s) => s.id === 'ar-in')!;
    assert.equal(inRow.last_active_in_range, '2026-12-14T20:30:00.000Z');
    for (const s of body.sessions) {
      assert.equal(typeof s.last_active_in_range, 'string');
    }
  });

  it('excludes a session whose span covers the range but has no event in it', async () => {
    const res = await app.request(`/api/sessions?${range}`);
    const body: SessionListResponse = await res.json();
    assert.ok(!body.sessions.some((s) => s.id === 'ar-span'));
    assert.ok(!body.sessions.some((s) => s.id === 'ar-edge'), 'event at active_to is outside the half-open range');
  });

  it('normalizes non-canonical date values before filtering', async () => {
    const res = await app.request('/api/sessions?active_from=2026-12-14&active_to=2026-12-15T00:00:00Z');
    assert.equal(res.status, 200);
    const body: SessionListResponse = await res.json();
    assert.equal(body.total, 4);
  });

  it('treats an active_to past year 9999 as open-ended', async () => {
    const to = encodeURIComponent('+010000-01-01T00:00:00.000Z');
    const res = await app.request(`/api/sessions?active_from=${encodeURIComponent(FROM)}&active_to=${to}`);
    assert.equal(res.status, 200);
    const body: SessionListResponse = await res.json();
    const ids = body.sessions.map((s) => s.id).sort();
    assert.deepEqual(ids, ['ar-beta', 'ar-content', 'ar-edge', 'ar-in', 'ar-noq', 'ar-span']);
  });

  for (const [label, qs] of [
    ['only active_from', `active_from=${encodeURIComponent(FROM)}`],
    ['only active_to', `active_to=${encodeURIComponent(TO)}`],
    ['an unparseable value', `active_from=yesterday-ish&active_to=${encodeURIComponent(TO)}`],
  ] as const) {
    it(`returns 400 with an actionable error for ${label}`, async () => {
      const res = await app.request(`/api/sessions?${qs}`);
      assert.equal(res.status, 400);
      const body = await res.json() as { error: string };
      assert.match(body.error, /active_from/);
      assert.match(body.error, /active_to/);
      assert.match(body.error, /e\.g\./);
    });
  }

  it('omits last_active_in_range when no range is set', async () => {
    const res = await app.request('/api/sessions');
    assert.equal(res.status, 200);
    const body: SessionListResponse = await res.json();
    assert.equal(body.total, 7);
    for (const s of body.sessions) {
      assert.ok(!('last_active_in_range' in s));
    }
  });

  it('ANDs the range with q and project_path, and total matches', async () => {
    const res = await app.request(`/api/sessions?${range}&q=refactor&project_path=${encodeURIComponent('/p/alpha')}`);
    assert.equal(res.status, 200);
    const body: SessionListResponse = await res.json();
    const ids = body.sessions.map((s) => s.id).sort();
    assert.deepEqual(ids, ['ar-content', 'ar-in']);
    assert.equal(body.total, 2);
    for (const s of body.sessions) {
      assert.equal(typeof s.last_active_in_range, 'string');
    }
  });

  it('pages a ranged result with limit/offset while total stays the full count', async () => {
    const res = await app.request(`/api/sessions?${range}&limit=1&offset=1`);
    const body: SessionListResponse = await res.json();
    assert.equal(body.sessions.length, 1);
    assert.equal(body.total, 4);
  });
});
