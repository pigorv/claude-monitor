import { describe, it, beforeAll, afterAll, afterEach, vi } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getDb, closeDb, insertSession, insertEvent } from '../../../src/db/index.js';
import { listSessions, type SessionFilters } from '../../../src/db/queries/sessions.js';
import type { Session, Event } from '../../../src/shared/types.js';

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-1',
    project_path: '/p/main',
    project_name: 'main',
    model: 'claude-sonnet-4-20250514',
    models_used: null,
    efforts_used: null,
    source: 'startup',
    status: 'completed',
    started_at: '2025-03-01T00:00:00.000Z',
    ended_at: '2025-03-01T01:00:00.000Z',
    duration_ms: 3600000,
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
    summary: null,
    end_reason: null,
    transcript_path: '/tmp/t.jsonl',
    metadata: null,
    invocations: null,
    started_with: null,
    ...overrides,
  };
}

function makeEvent(overrides: Partial<Omit<Event, 'id'>> = {}): Omit<Event, 'id'> {
  return {
    session_id: 'sess-1',
    agent_id: null,
    event_type: 'assistant_message',
    event_source: 'transcript_import',
    tool_name: null,
    timestamp: '2025-03-01T00:05:00.000Z',
    sequence_num: 1,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    context_pct: 0,
    input_preview: null,
    input_data: null,
    output_preview: null,
    output_data: null,
    thinking_summary: null,
    thinking_text: null,
    duration_ms: null,
    metadata: null,
    ...overrides,
  };
}

/** Seed a session plus events at the given timestamps (sequence numbers in order). */
function seed(session: Partial<Session>, events: (string | Partial<Omit<Event, 'id'>>)[]): void {
  insertSession(makeSession(session));
  events.forEach((ev, i) => {
    const extra = typeof ev === 'string' ? { timestamp: ev } : ev;
    insertEvent(makeEvent({ session_id: session.id, sequence_num: i + 1, ...extra }));
  });
}

// One-day range, half-open: [2025-03-10, 2025-03-11).
const RANGE = { activeFrom: '2025-03-10T00:00:00.000Z', activeTo: '2025-03-11T00:00:00.000Z' };

function ids(filters: SessionFilters): string[] {
  return listSessions({ limit: 1000, ...filters }).sessions.map((s) => s.id).sort();
}

describe('listSessions activity range (activeFrom/activeTo)', () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'active-range-test-'));
    getDb(join(tmpDir, 'test.sqlite'));

    // Started long before the range, has events inside it → in.
    seed({ id: 'long-active', started_at: '2025-03-01T00:00:00.000Z', ended_at: '2025-03-20T00:00:00.000Z' }, [
      '2025-03-05T00:00:00.000Z',
      '2025-03-10T09:00:00.000Z',
      '2025-03-10T15:00:00.000Z',
      '2025-03-15T00:00:00.000Z',
    ]);
    // Start→end span covers the range but no event inside it → out.
    seed({ id: 'span-quiet', started_at: '2025-03-01T00:00:00.000Z', ended_at: '2025-03-20T00:00:00.000Z' }, [
      '2025-03-05T00:00:00.000Z',
      '2025-03-15T00:00:00.000Z',
    ]);
    // Event at activeTo - 1 ms → in.
    seed({ id: 'edge-before-to', started_at: '2025-03-10T20:00:00.000Z', ended_at: '2025-03-11T02:00:00.000Z' }, [
      '2025-03-10T23:59:59.999Z',
      '2025-03-11T01:00:00.000Z',
    ]);
    // Only event exactly at activeTo → out (half-open upper bound).
    seed({ id: 'edge-at-to', started_at: '2025-03-10T22:00:00.000Z', ended_at: '2025-03-11T02:00:00.000Z' }, [
      '2025-03-11T00:00:00.000Z',
    ]);
    // JSONL stamp without milliseconds on the last day → in.
    seed({ id: 'no-ms', started_at: '2025-03-10T23:00:00.000Z', ended_at: '2025-03-11T01:00:00.000Z' }, [
      '2025-03-10T23:59:59Z',
    ]);
    // ended_at NULL but an in-range event → in (pre-filter must not drop it).
    seed({ id: 'open-ended', started_at: '2025-03-09T00:00:00.000Z', ended_at: null, status: 'active' }, [
      '2025-03-10T08:00:00.000Z',
    ]);
    // Sub-agent still working after the parent's last message (ended_at) → in.
    seed({ id: 'agent-late', started_at: '2025-03-09T20:00:00.000Z', ended_at: '2025-03-09T23:50:00.000Z' }, [
      '2025-03-09T23:50:00.000Z',
      { timestamp: '2025-03-10T02:00:00.000Z', agent_id: 'agent-x' },
    ]);
    // Event exactly at activeFrom → in (inclusive lower bound).
    seed({ id: 'at-from', started_at: '2025-03-09T00:00:00.000Z', ended_at: '2025-03-10T00:30:00.000Z' }, [
      '2025-03-10T00:00:00.000Z',
    ]);
    // Entirely before / after the range → out.
    seed({ id: 'long-ago', started_at: '2025-02-01T00:00:00.000Z', ended_at: '2025-02-02T00:00:00.000Z' }, [
      '2025-02-01T00:10:00.000Z',
    ]);
    seed({ id: 'later', started_at: '2025-03-12T00:00:00.000Z', ended_at: '2025-03-12T01:00:00.000Z' }, [
      '2025-03-12T00:10:00.000Z',
    ]);

    // Combination fixtures: different project + model, message content for FTS.
    const other = { project_path: '/p/other', project_name: 'other', model: 'claude-opus-4-20250514' };
    seed({ ...other, id: 'worktree-in', started_at: '2025-03-10T09:00:00.000Z', ended_at: '2025-03-10T12:00:00.000Z' }, [
      { timestamp: '2025-03-10T10:00:00.000Z', event_type: 'user_message', input_data: 'please set up a worktree' },
    ]);
    seed({ ...other, id: 'worktree-out', started_at: '2025-03-12T09:00:00.000Z', ended_at: '2025-03-12T12:00:00.000Z' }, [
      { timestamp: '2025-03-12T10:00:00.000Z', event_type: 'user_message', input_data: 'another worktree question' },
    ]);
    // Metadata-only q path ("!!!" yields no FTS expression).
    seed({ id: 'meta-in', summary: 'note !!! here', started_at: '2025-03-10T10:00:00.000Z', ended_at: '2025-03-10T12:00:00.000Z' }, [
      '2025-03-10T11:00:00.000Z',
    ]);
    seed({ id: 'meta-out', summary: 'note !!! there', started_at: '2025-03-01T10:00:00.000Z', ended_at: '2025-03-01T12:00:00.000Z' }, [
      '2025-03-01T11:00:00.000Z',
    ]);
  });

  afterAll(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const IN_RANGE = ['agent-late', 'at-from', 'edge-before-to', 'long-active', 'meta-in', 'no-ms', 'open-ended', 'worktree-in'];

  it('returns exactly the sessions with an event in [activeFrom, activeTo)', () => {
    const result = listSessions({ ...RANGE, limit: 1000 });
    assert.deepEqual(result.sessions.map((s) => s.id).sort(), IN_RANGE);
    assert.equal(result.total, IN_RANGE.length);
  });

  it('includes a session that started before the range; excludes one whose span covers it without events', () => {
    const got = ids(RANGE);
    assert.ok(got.includes('long-active'));
    assert.ok(!got.includes('span-quiet'));
  });

  it('treats the upper bound as exclusive and keeps second-precision stamps on the last day', () => {
    const got = ids(RANGE);
    assert.ok(got.includes('edge-before-to'), 'activeTo - 1 ms is included');
    assert.ok(!got.includes('edge-at-to'), 'exactly activeTo is excluded');
    assert.ok(got.includes('no-ms'), '…23:59:59Z (no millis) is included');
    assert.ok(got.includes('at-from'), 'exactly activeFrom is included');
  });

  it('keeps a session with NULL ended_at that has an in-range event', () => {
    assert.ok(ids(RANGE).includes('open-ended'));
  });

  it('keeps a session whose only in-range event is a sub-agent event after ended_at', () => {
    const row = listSessions({ ...RANGE, limit: 1000 }).sessions.find((s) => s.id === 'agent-late');
    assert.equal(row?.last_active_in_range, '2025-03-10T02:00:00.000Z');
  });

  it('sets last_active_in_range to the latest in-range event timestamp', () => {
    const byId = new Map(listSessions({ ...RANGE, limit: 1000 }).sessions.map((s) => [s.id, s]));
    assert.equal(byId.get('long-active')!.last_active_in_range, '2025-03-10T15:00:00.000Z');
    assert.equal(byId.get('edge-before-to')!.last_active_in_range, '2025-03-10T23:59:59.999Z');
    assert.equal(byId.get('no-ms')!.last_active_in_range, '2025-03-10T23:59:59Z');
    assert.equal(byId.get('at-from')!.last_active_in_range, '2025-03-10T00:00:00.000Z');
  });

  it('omits last_active_in_range when no range (or only one bound) is set', () => {
    for (const filters of [{}, { activeFrom: RANGE.activeFrom }, { activeTo: RANGE.activeTo }]) {
      const { sessions, total } = listSessions({ ...filters, limit: 1000 });
      assert.equal(total, 14, 'no range filter applied');
      for (const s of sessions) {
        assert.equal(s.last_active_in_range, undefined);
        assert.ok(!('last_active_in_range' in s));
      }
    }
  });

  it('ANDs with q on the FTS path', () => {
    const result = listSessions({ ...RANGE, q: 'worktree' });
    assert.equal(result.ftsMatch !== null, true, 'FTS path taken');
    assert.deepEqual(result.sessions.map((s) => s.id), ['worktree-in']);
    assert.equal(result.total, 1);
    assert.equal(result.sessions[0].last_active_in_range, '2025-03-10T10:00:00.000Z');
    // Sanity: without the range both sessions match.
    assert.equal(listSessions({ q: 'worktree' }).total, 2);
  });

  it('ANDs with q on the metadata-only path', () => {
    const result = listSessions({ ...RANGE, q: '!!!' });
    assert.equal(result.ftsMatch, null, 'metadata-only path taken');
    assert.deepEqual(result.sessions.map((s) => s.id), ['meta-in']);
    assert.equal(result.total, 1);
    assert.equal(listSessions({ q: '!!!' }).total, 2);
  });

  it('ANDs with projectExact', () => {
    const other = listSessions({ ...RANGE, projectExact: '/p/other' });
    assert.deepEqual(other.sessions.map((s) => s.id), ['worktree-in']);
    assert.equal(other.total, 1);

    const main = listSessions({ ...RANGE, projectExact: '/p/main', limit: 1000 });
    const expected = IN_RANGE.filter((id) => id !== 'worktree-in');
    assert.deepEqual(main.sessions.map((s) => s.id).sort(), expected);
    assert.equal(main.total, expected.length);
  });

  it('ANDs with model', () => {
    const result = listSessions({ ...RANGE, model: 'opus' });
    assert.deepEqual(result.sessions.map((s) => s.id), ['worktree-in']);
    assert.equal(result.total, 1);
  });

  it('pages with limit/offset while total counts all matches', () => {
    const page1 = listSessions({ ...RANGE, limit: 3, offset: 0 });
    const page2 = listSessions({ ...RANGE, limit: 3, offset: 3 });
    const page3 = listSessions({ ...RANGE, limit: 3, offset: 6 });
    assert.equal(page1.total, IN_RANGE.length);
    assert.equal(page2.total, IN_RANGE.length);
    const all = [...page1.sessions, ...page2.sessions, ...page3.sessions].map((s) => s.id);
    assert.deepEqual([...all].sort(), IN_RANGE);
  });

  /** Capture the SQL listSessions prepares, then EXPLAIN QUERY PLAN it with the same params. */
  function planFor(filters: SessionFilters): string[] {
    const db = getDb();
    const prepare = db.prepare.bind(db);
    let captured: string | undefined;
    vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      captured = sql;
      return prepare(sql);
    }) as typeof db.prepare);
    listSessions(filters);
    vi.restoreAllMocks();
    assert.ok(captured, 'listSessions prepared a statement');

    const params: Record<string, unknown> = {
      activeFrom: filters.activeFrom,
      activeTo: filters.activeTo,
      limit: 50,
      offset: 0,
    };
    if (filters.q) params.q = `%${filters.q}%`;
    if (captured!.includes('@fts')) params.fts = '"worktree"*';
    const rows = db.prepare(`EXPLAIN QUERY PLAN ${captured}`).all(params) as { detail: string }[];
    return rows.map((r) => r.detail);
  }

  it('uses idx_events_session_time and never fully scans events (plain path)', () => {
    const plan = planFor({ ...RANGE });
    const text = plan.join('\n');
    assert.match(text, /idx_events_session_time/);
    for (const line of plan) {
      assert.doesNotMatch(line, /^SCAN (e|events)\b/, `unexpected events scan: ${line}`);
    }
  });

  it('uses idx_events_session_time for the range probes on the FTS path', () => {
    const plan = planFor({ ...RANGE, q: 'worktree' });
    const text = plan.join('\n');
    assert.match(text, /SEARCH e USING (COVERING )?INDEX idx_events_session_time/);
    for (const line of plan) {
      assert.doesNotMatch(line, /^SCAN (e|events)\b/, `unexpected events scan: ${line}`);
    }
  });
});
