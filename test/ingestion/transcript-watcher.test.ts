import { describe, it, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  copyFileSync,
  cpSync,
  writeFileSync,
  appendFileSync,
  statSync,
  readFileSync,
  renameSync,
  utimesSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getDb, closeDb } from '../../src/db/index.js';
import {
  getSession,
  getAgentRelationships,
  getSessionImportCheckpoint,
} from '../../src/db/queries/sessions.js';
import { importTranscript } from '../../src/ingestion/transcript-importer.js';
import { createTranscriptWatcher } from '../../src/ingestion/transcript-watcher.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn: () => boolean, timeoutMs = 5000, intervalMs = 100): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await sleep(intervalMs);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

const FIXTURE = join(import.meta.dirname!, '..', 'fixtures', 'happy', 'sample-session.jsonl');

/** Materialize the sample transcript under a chosen session id (the fixture bakes "sess-001"). */
function writeTranscriptWithId(destPath: string, sessionId: string): void {
  const rewritten = readFileSync(FIXTURE, 'utf8')
    .trim()
    .split('\n')
    .map((line) => {
      // The fixture intentionally contains a malformed line to exercise the
      // parser's resilience — pass anything that isn't JSON through untouched.
      try {
        const obj = JSON.parse(line);
        if (obj.sessionId) obj.sessionId = sessionId;
        return JSON.stringify(obj);
      } catch {
        return line;
      }
    })
    .join('\n');
  writeFileSync(destPath, rewritten + '\n');
}

describe('transcript-watcher', () => {
  let tmpDir: string;
  let projectsDir: string;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'transcript-watcher-test-'));
    projectsDir = join(tmpDir, 'projects');
    mkdirSync(projectsDir, { recursive: true });
    getDb(join(tmpDir, 'test.sqlite'));
  });

  afterAll(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('auto-imports new transcript files', async () => {
    // Create a project directory and copy a fixture transcript into it
    const projDir = join(projectsDir, '-tmp-my-project');
    mkdirSync(projDir, { recursive: true });

    const watcher = createTranscriptWatcher({
      projectsPath: projectsDir,
      pollIntervalMs: 200,
    });
    watcher.start();

    try {
      // Copy transcript into the projects directory — watcher should pick it up
      copyFileSync(FIXTURE, join(projDir, 'sess-001.jsonl'));

      await waitFor(() => {
        const session = getSession('sess-001');
        return session !== undefined;
      });

      const session = getSession('sess-001');
      assert.ok(session, 'Session should be imported');
      assert.equal(session.id, 'sess-001');
    } finally {
      watcher.stop();
    }
  });

  it('does not re-import unchanged files', async () => {
    // sess-001 was imported in the previous test. Start a new watcher —
    // it should seed mtimes and skip it.
    const watcher = createTranscriptWatcher({
      projectsPath: projectsDir,
      pollIntervalMs: 200,
    });
    watcher.start();

    try {
      // Wait a few poll cycles
      await sleep(600);

      // Session still exists, no errors
      const session = getSession('sess-001');
      assert.ok(session);
    } finally {
      watcher.stop();
    }
  });

  it('imports a transcript already on disk before start() (regression: #62)', async () => {
    // A transcript that appeared while the server was down: it exists on disk
    // BEFORE the watcher starts and has never been imported. It must import on
    // the first scan, not get silently skipped by mtime seeding.
    const projDir = join(projectsDir, '-tmp-cold-start');
    mkdirSync(projDir, { recursive: true });
    writeTranscriptWithId(join(projDir, 'sess-cold.jsonl'), 'sess-cold');

    assert.equal(getSession('sess-cold'), undefined, 'precondition: not yet imported');

    const watcher = createTranscriptWatcher({
      projectsPath: projectsDir,
      pollIntervalMs: 200,
    });
    watcher.start();

    try {
      await waitFor(() => getSession('sess-cold') !== undefined);
      const session = getSession('sess-cold');
      assert.ok(session, 'Transcript present before start() should import on first scan');
      assert.equal(session.id, 'sess-cold');
    } finally {
      watcher.stop();
    }
  });

  it('re-imports a session appended-to while the watcher was down (regression: #62)', async () => {
    const projDir = join(projectsDir, '-tmp-append-while-down');
    mkdirSync(projDir, { recursive: true });
    const file = join(projDir, 'sess-append.jsonl');
    writeTranscriptWithId(file, 'sess-append');

    // First run: import the session, then stop the watcher.
    const first = createTranscriptWatcher({ projectsPath: projectsDir, pollIntervalMs: 200 });
    first.start();
    await waitFor(() => getSession('sess-append') !== undefined);
    const before = getSession('sess-append');
    assert.ok(before);
    first.stop();
    await sleep(250); // let any in-flight scan settle

    // While "down", append a later message and force a newer mtime so the change
    // is unambiguous regardless of filesystem mtime resolution.
    const appended =
      JSON.stringify({
        parentUuid: 'x',
        cwd: '/tmp/project',
        sessionId: 'sess-append',
        version: '2.1.0',
        type: 'user',
        message: { role: 'user', content: 'a message added while the watcher was down' },
        timestamp: '2026-12-31T00:00:00.000Z',
        uuid: 'uuid-appended-while-down',
      }) + '\n';
    writeFileSync(file, readFileSync(file, 'utf8') + appended);
    const future = new Date('2031-01-01T00:00:00.000Z');
    utimesSync(file, future, future);

    // A fresh watcher (empty in-memory state) seeds from the persisted mtime,
    // sees the file is newer, and re-imports — reflecting the appended message.
    const second = createTranscriptWatcher({ projectsPath: projectsDir, pollIntervalMs: 200 });
    second.start();
    try {
      await waitFor(() => getSession('sess-append')?.ended_at !== before!.ended_at);
      const after = getSession('sess-append');
      assert.equal(
        after?.ended_at,
        '2026-12-31T00:00:00.000Z',
        'appended message should be picked up after restart',
      );
    } finally {
      second.stop();
    }
  });

  it('collects and imports a deeply nested Workflow subagent transcript', async () => {
    // Workflow subagents live under `subagents/workflows/<runId>/agent-*.jsonl`
    // — deeper than the flat `subagents/*.jsonl` layout. The watcher's recursive
    // collectFiles() must walk into these nested dirs so the parent import
    // attributes the nested subagent instead of dropping it.
    const projDir = join(projectsDir, '-tmp-nested-workflow');
    mkdirSync(projDir, { recursive: true });

    const fixtureDir = join(import.meta.dirname!, '..', 'fixtures', 'subagent');
    // Parent transcript alongside its {parentBasename}/subagents/... tree.
    copyFileSync(
      join(fixtureDir, 'nested-workflow-parent.jsonl'),
      join(projDir, 'nested-workflow-parent.jsonl'),
    );
    cpSync(
      join(fixtureDir, 'nested-workflow-parent'),
      join(projDir, 'nested-workflow-parent'),
      { recursive: true },
    );

    const watcher = createTranscriptWatcher({
      projectsPath: projectsDir,
      pollIntervalMs: 200,
    });
    watcher.start();

    try {
      // The nested subagent is attributed only if collectFiles walked into
      // `subagents/workflows/<runId>/` and the parent import processed it.
      await waitFor(
        () =>
          getAgentRelationships('nested-workflow-parent').some(
            (rel) => rel.child_agent_id === 'workflows/wf-run-01/agent-abc123def456789',
          ),
      );

      const nestedRel = getAgentRelationships('nested-workflow-parent').find(
        (rel) => rel.child_agent_id === 'workflows/wf-run-01/agent-abc123def456789',
      );
      assert.ok(nestedRel, 'nested Workflow subagent should be imported');
      assert.ok(
        nestedRel.child_transcript_path?.includes(join('subagents', 'workflows', 'wf-run-01')),
        'relationship should point at the deeply nested subagent transcript',
      );
    } finally {
      watcher.stop();
    }
  });

  it('start/stop/isRunning work correctly', () => {
    const watcher = createTranscriptWatcher({
      projectsPath: projectsDir,
      pollIntervalMs: 1000,
    });

    assert.equal(watcher.isRunning, false);

    watcher.start();
    assert.equal(watcher.isRunning, true);

    // Double-start is a no-op
    watcher.start();
    assert.equal(watcher.isRunning, true);

    watcher.stop();
    assert.equal(watcher.isRunning, false);

    // Double-stop is safe
    watcher.stop();
    assert.equal(watcher.isRunning, false);
  });

  it('handles non-existent projects directory', () => {
    const watcher = createTranscriptWatcher({
      projectsPath: join(tmpDir, 'does-not-exist'),
      pollIntervalMs: 1000,
    });

    // Should not throw
    watcher.start();
    assert.equal(watcher.isRunning, true);
    watcher.stop();
  });

  it('skips invalid JSONL files gracefully', async () => {
    const projDir = join(projectsDir, '-tmp-bad-project');
    mkdirSync(projDir, { recursive: true });
    writeFileSync(join(projDir, 'bad-session.jsonl'), 'not valid json\n');

    const watcher = createTranscriptWatcher({
      projectsPath: projectsDir,
      pollIntervalMs: 200,
    });
    watcher.start();

    try {
      // Wait a couple poll cycles — should not crash
      await sleep(600);
      assert.equal(watcher.isRunning, true);
    } finally {
      watcher.stop();
    }
  });
});

// The watcher is already running (so its startup seeding never saw the file) when
// a transcript is imported another way — POST /api/reimport or the CLI. Only
// setInterval is faked, so each test decides exactly when the watcher's first look
// at the file happens instead of racing the poll.
describe('transcript-watcher first sight of an already-imported session', () => {
  const POLL_MS = 1_000;
  const APPENDED_AT = '2026-12-31T00:00:00.000Z';
  let tmpDir: string;
  let projectsDir: string;
  let projDir: string;
  let watcher: ReturnType<typeof createTranscriptWatcher>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    tmpDir = mkdtempSync(join(tmpdir(), 'transcript-watcher-first-sight-'));
    projectsDir = join(tmpDir, 'projects');
    projDir = join(projectsDir, '-tmp-my-project');
    mkdirSync(projDir, { recursive: true });
    getDb(join(tmpDir, 'test.sqlite'));
    // Nothing on disk yet: the scan start() runs finds no files and completes.
    watcher = createTranscriptWatcher({ projectsPath: projectsDir, pollIntervalMs: POLL_MS });
    watcher.start();
  });

  afterEach(() => {
    watcher.stop();
    vi.useRealTimers();
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Append one user turn and move the mtime forward, whatever the fs resolution. */
  function appendTurn(file: string, sessionId: string): void {
    const turn = {
      parentUuid: 'x',
      cwd: '/tmp/project',
      sessionId,
      version: '2.1.0',
      type: 'user',
      message: { role: 'user', content: 'a turn appended after the manual import' },
      timestamp: APPENDED_AT,
      uuid: `uuid-appended-${sessionId}`,
    };
    appendFileSync(file, JSON.stringify(turn) + '\n');
    const later = new Date(statSync(file).mtimeMs + 5_000);
    utimesSync(file, later, later);
  }

  function eventIds(sessionId: string): unknown[] {
    return getDb().prepare('SELECT id FROM events WHERE session_id = ? ORDER BY id').all(sessionId);
  }

  /** Run one poll to completion: a sentinel that sorts last is imported last. */
  async function scanOnce(): Promise<void> {
    const sentinelDir = join(projectsDir, 'zzz-sentinel');
    mkdirSync(sentinelDir, { recursive: true });
    writeTranscriptWithId(join(sentinelDir, 'sess-sentinel.jsonl'), 'sess-sentinel');
    vi.advanceTimersByTime(POLL_MS);
    await waitFor(() => getSession('sess-sentinel') !== undefined, 5000, 10);
  }

  // The importer recognizes an existing session before parsing when the filename is
  // the session id, and only after parsing otherwise. Both paths must notice.
  for (const { path, fileName } of [
    { path: 'pre-parse', fileName: 'sess-manual.jsonl' },
    { path: 'post-parse', fileName: 'renamed.jsonl' },
  ]) {
    it(`picks up a turn appended between a manual import and the first scan (${path})`, async () => {
      const file = join(projDir, fileName);
      writeTranscriptWithId(file, 'sess-manual');
      await importTranscript(file, { force: true });
      appendTurn(file, 'sess-manual');
      assert.notEqual(getSession('sess-manual')?.ended_at, APPENDED_AT, 'precondition: not imported');

      await scanOnce();

      assert.equal(getSession('sess-manual')?.ended_at, APPENDED_AT);
      assert.equal(
        getSessionImportCheckpoint('sess-manual')?.last_imported_mtime,
        statSync(file).mtimeMs,
      );
    });

    it(`still picks it up when a non-force import skipped the grown file first (${path})`, async () => {
      const file = join(projDir, fileName);
      writeTranscriptWithId(file, 'sess-manual');
      await importTranscript(file);
      appendTurn(file, 'sess-manual');
      const skipped = await importTranscript(file);
      assert.equal(skipped.skipped, true, 'a plain import still skips existing sessions');

      await scanOnce();

      assert.equal(getSession('sess-manual')?.ended_at, APPENDED_AT);
    });
  }

  it('does not re-import an unchanged session', async () => {
    const file = join(projDir, 'sess-manual.jsonl');
    writeTranscriptWithId(file, 'sess-manual');
    await importTranscript(file);
    const before = eventIds('sess-manual');

    await scanOnce();

    assert.deepEqual(eventIds('sess-manual'), before, 'events must not be rewritten');
  });

  it('backfills a null stored mtime without re-importing', async () => {
    const file = join(projDir, 'sess-manual.jsonl');
    writeTranscriptWithId(file, 'sess-manual');
    await importTranscript(file);
    getDb().prepare('UPDATE sessions SET last_imported_mtime = NULL WHERE id = ?').run('sess-manual');
    const before = eventIds('sess-manual');

    await scanOnce();

    assert.equal(
      getSessionImportCheckpoint('sess-manual')?.last_imported_mtime,
      statSync(file).mtimeMs,
    );
    assert.deepEqual(eventIds('sess-manual'), before, 'events must not be rewritten');
  });

  it('does not let a newer, differently named file with the same session id replace the session', async () => {
    const file = join(projDir, 'sess-manual.jsonl');
    writeTranscriptWithId(file, 'sess-manual');
    await importTranscript(file);
    const storedMtime = getSessionImportCheckpoint('sess-manual')?.last_imported_mtime;

    // Sorts after the real transcript, so its mtime would be the one left behind.
    const other = join(projDir, 'zz-other.jsonl');
    writeTranscriptWithId(other, 'sess-manual');
    appendTurn(other, 'sess-manual');

    await scanOnce();

    assert.equal(getSession('sess-manual')?.transcript_path, file);
    assert.equal(
      getSessionImportCheckpoint('sess-manual')?.last_imported_mtime,
      storedMtime,
      "another file's mtime must not mark this session as up to date",
    );
  });

  it('does not let a newer, same-named file in another project directory replace the session', async () => {
    const file = join(projDir, 'sess-manual.jsonl');
    writeTranscriptWithId(file, 'sess-manual');
    await importTranscript(file);
    const storedMtime = getSessionImportCheckpoint('sess-manual')?.last_imported_mtime;
    const before = eventIds('sess-manual');

    const otherDir = join(projectsDir, '-tmp-other-project');
    mkdirSync(otherDir, { recursive: true });
    const other = join(otherDir, 'sess-manual.jsonl');
    writeTranscriptWithId(other, 'sess-manual');
    appendTurn(other, 'sess-manual');

    await scanOnce();

    assert.equal(getSession('sess-manual')?.transcript_path, file);
    assert.equal(getSessionImportCheckpoint('sess-manual')?.last_imported_mtime, storedMtime);
    assert.deepEqual(eventIds('sess-manual'), before, 'events must not be rewritten');
  });

  it('follows a transcript that was moved to another project directory and then grew', async () => {
    const file = join(projDir, 'sess-manual.jsonl');
    writeTranscriptWithId(file, 'sess-manual');
    await importTranscript(file);

    const movedDir = join(projectsDir, '-tmp-moved-project');
    mkdirSync(movedDir, { recursive: true });
    const moved = join(movedDir, 'sess-manual.jsonl');
    renameSync(file, moved);
    appendTurn(moved, 'sess-manual');

    await scanOnce();

    assert.equal(getSession('sess-manual')?.transcript_path, moved);
    assert.equal(getSession('sess-manual')?.ended_at, APPENDED_AT);
  });
});
