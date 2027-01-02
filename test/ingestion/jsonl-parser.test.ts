import { describe, it, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { parseLine, parseTranscript, parseTranscriptWithTitle } from '../../src/ingestion/jsonl-parser.js';

const FIXTURE_PATH = join(import.meta.dirname, '..', 'fixtures', 'happy', 'sample-session.jsonl');

describe('parseLine', () => {
  it('should return null for empty lines', () => {
    assert.equal(parseLine(''), null);
    assert.equal(parseLine('   '), null);
  });

  it('should return null for malformed JSON', () => {
    assert.equal(parseLine('this is not json {{{'), null);
  });

  it('should skip file-history-snapshot lines', () => {
    const line = JSON.stringify({
      type: 'file-history-snapshot',
      messageId: 'msg-1',
      snapshot: {},
    });
    assert.equal(parseLine(line), null);
  });

  it('should skip progress lines', () => {
    const line = JSON.stringify({
      type: 'progress',
      data: { type: 'hook_progress' },
      timestamp: '2026-01-01T00:00:00.000Z',
      uuid: 'uuid-1',
    });
    assert.equal(parseLine(line), null);
  });

  it('should skip system lines with turn_duration subtype', () => {
    const line = JSON.stringify({
      type: 'system',
      subtype: 'turn_duration',
      durationMs: 5000,
      timestamp: '2026-01-01T00:00:00.000Z',
      uuid: 'uuid-1',
    });
    assert.equal(parseLine(line), null);
  });

  it('should parse a user message with string content', () => {
    const line = JSON.stringify({
      type: 'user',
      uuid: 'uuid-1',
      parentUuid: null,
      timestamp: '2026-01-01T00:00:00.000Z',
      sessionId: 'sess-1',
      cwd: '/tmp',
      message: { role: 'user', content: 'Hello world' },
    });
    const msg = parseLine(line);
    assert.ok(msg);
    assert.equal(msg.type, 'user');
    assert.equal(msg.uuid, 'uuid-1');
    assert.equal(msg.sessionId, 'sess-1');
    assert.equal(msg.cwd, '/tmp');
    assert.equal(msg.content.length, 1);
    assert.equal(msg.content[0].type, 'text');
    assert.equal((msg.content[0] as { text: string }).text, 'Hello world');
  });

  it('should parse an assistant message with thinking, text, and tool_use', () => {
    const line = JSON.stringify({
      type: 'assistant',
      uuid: 'uuid-2',
      parentUuid: 'uuid-1',
      timestamp: '2026-01-01T00:01:00.000Z',
      sessionId: 'sess-1',
      cwd: '/tmp',
      message: {
        model: 'claude-opus-4-6',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Let me think...', signature: 'sig123' },
          { type: 'text', text: 'Here is my answer.' },
          { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/tmp/f.ts' } },
        ],
        usage: {
          input_tokens: 1000,
          output_tokens: 200,
          cache_read_input_tokens: 500,
          cache_creation_input_tokens: 100,
        },
      },
    });
    const msg = parseLine(line);
    assert.ok(msg);
    assert.equal(msg.type, 'assistant');
    assert.equal(msg.model, 'claude-opus-4-6');
    assert.equal(msg.content.length, 3);
    assert.equal(msg.content[0].type, 'thinking');
    assert.equal(msg.content[1].type, 'text');
    assert.equal(msg.content[2].type, 'tool_use');
    assert.ok(msg.usage);
    assert.equal(msg.usage.input_tokens, 1000);
    assert.equal(msg.usage.output_tokens, 200);
    assert.equal(msg.usage.cache_read_input_tokens, 500);
    assert.equal(msg.usage.cache_creation_input_tokens, 100);
  });

  it('should read the cache_creation 5m/1h split from the breakdown object', () => {
    const line = JSON.stringify({
      type: 'assistant',
      uuid: 'uuid-split',
      timestamp: '2026-01-01T00:01:00.000Z',
      sessionId: 'sess-1',
      cwd: '/tmp',
      message: {
        model: 'claude-opus-4-6',
        role: 'assistant',
        content: [{ type: 'text', text: 'hi' }],
        usage: {
          input_tokens: 1000,
          output_tokens: 200,
          cache_creation_input_tokens: 150,
          cache_creation: {
            ephemeral_5m_input_tokens: 100,
            ephemeral_1h_input_tokens: 50,
          },
        },
      },
    });
    const msg = parseLine(line);
    assert.ok(msg);
    assert.ok(msg.usage);
    assert.equal(msg.usage.cache_creation_input_tokens, 150);
    assert.equal(msg.usage.cache_creation_5m_input_tokens, 100);
    assert.equal(msg.usage.cache_split_inferred, undefined);
    assert.equal(msg.usage.cache_creation_1h_input_tokens, 50);
    // 5m + 1h <= combined total
    assert.ok(
      (msg.usage.cache_creation_5m_input_tokens ?? 0) +
        (msg.usage.cache_creation_1h_input_tokens ?? 0) <=
        (msg.usage.cache_creation_input_tokens ?? 0)
    );
  });

  it('should fall back to a legacy flat cache_creation_input_tokens (no breakdown object)', () => {
    const line = JSON.stringify({
      type: 'assistant',
      uuid: 'uuid-legacy',
      timestamp: '2026-01-01T00:01:00.000Z',
      sessionId: 'sess-1',
      cwd: '/tmp',
      message: {
        model: 'claude-opus-4-6',
        role: 'assistant',
        content: [{ type: 'text', text: 'hi' }],
        usage: {
          input_tokens: 1000,
          output_tokens: 200,
          cache_creation_input_tokens: 80,
        },
      },
    });
    const msg = parseLine(line);
    assert.ok(msg);
    assert.ok(msg.usage);
    assert.equal(msg.usage.cache_creation_input_tokens, 80);
    assert.equal(msg.usage.cache_creation_5m_input_tokens, 80);
    assert.equal(msg.usage.cache_split_inferred, true);
    assert.equal(msg.usage.cache_creation_1h_input_tokens, 0);
  });

  it('should count an unknown granularity in the combined total without dropping it', () => {
    const line = JSON.stringify({
      type: 'assistant',
      uuid: 'uuid-unknown',
      timestamp: '2026-01-01T00:01:00.000Z',
      sessionId: 'sess-1',
      cwd: '/tmp',
      message: {
        model: 'claude-opus-4-6',
        role: 'assistant',
        content: [{ type: 'text', text: 'hi' }],
        usage: {
          input_tokens: 1000,
          output_tokens: 200,
          // No top-level flat field: total must be summed from ALL ephemeral_* keys.
          cache_creation: {
            ephemeral_5m_input_tokens: 100,
            ephemeral_1h_input_tokens: 50,
            ephemeral_30m_input_tokens: 25,
          },
        },
      },
    });
    const msg = parseLine(line);
    assert.ok(msg);
    assert.ok(msg.usage);
    // Combined total includes the unknown granularity (100 + 50 + 25).
    assert.equal(msg.usage.cache_creation_input_tokens, 175);
    assert.equal(msg.usage.cache_creation_5m_input_tokens, 100);
    assert.equal(msg.usage.cache_creation_1h_input_tokens, 50);
    // The unattributed remainder is preserved: 5m + 1h < combined.
    assert.ok(
      (msg.usage.cache_creation_5m_input_tokens ?? 0) +
        (msg.usage.cache_creation_1h_input_tokens ?? 0) <
        (msg.usage.cache_creation_input_tokens ?? 0)
    );
  });

  it('should parse a user message with tool_result content array', () => {
    const line = JSON.stringify({
      type: 'user',
      uuid: 'uuid-3',
      parentUuid: 'uuid-2',
      timestamp: '2026-01-01T00:02:00.000Z',
      sessionId: 'sess-1',
      cwd: '/tmp',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tool-1', content: 'file contents here' },
        ],
      },
    });
    const msg = parseLine(line);
    assert.ok(msg);
    assert.equal(msg.content.length, 1);
    assert.equal(msg.content[0].type, 'tool_result');
  });

  it('should copy agentId/agentType from toolUseResult onto the tool_result block', () => {
    const line = JSON.stringify({
      type: 'user',
      uuid: 'uuid-agent-result',
      parentUuid: 'uuid-agent-call',
      timestamp: '2026-01-01T00:03:00.000Z',
      sessionId: 'sess-1',
      toolUseResult: {
        status: 'completed',
        agentId: 'ab92a2555e4bfa5a5',
        agentType: 'Explore',
        totalTokens: 1234,
      },
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tool-agent', content: 'summary text' },
        ],
      },
    });
    const msg = parseLine(line);
    assert.ok(msg);
    const block = msg.content[0];
    assert.equal(block.type, 'tool_result');
    if (block.type === 'tool_result') {
      assert.equal(block.agentId, 'ab92a2555e4bfa5a5');
      assert.equal(block.agentType, 'Explore');
    }
  });

  /** An assistant line, with `extra` merged onto the line itself (not the message wrapper). */
  function assistantLine(extra: Record<string, unknown>): string {
    return JSON.stringify({
      type: 'assistant',
      uuid: 'uuid-effort',
      parentUuid: null,
      timestamp: '2026-01-01T00:01:00.000Z',
      message: {
        model: 'claude-opus-4-6',
        role: 'assistant',
        content: [{ type: 'text', text: 'hi' }],
      },
      ...extra,
    });
  }

  it('should read effort from the line, keeping unfamiliar levels as they are', () => {
    for (const effort of ['high', 'xhigh', 'low']) {
      const msg = parseLine(assistantLine({ effort }));
      assert.ok(msg);
      assert.equal(msg.effort, effort);
    }
  });

  it('should leave effort undefined when it is missing or not a string', () => {
    for (const extra of [{}, { effort: null }, { effort: 3 }, { effort: { level: 'high' } }]) {
      const msg = parseLine(assistantLine(extra));
      assert.ok(msg);
      assert.equal(msg.effort, undefined);
    }
  });

  it('should return null for lines without a message wrapper', () => {
    const line = JSON.stringify({
      type: 'system',
      uuid: 'uuid-1',
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    assert.equal(parseLine(line), null);
  });
});

describe('parseTranscript', () => {
  it('should stream messages from a JSONL file, skipping non-message lines', async () => {
    const messages = [];
    for await (const msg of parseTranscript(FIXTURE_PATH)) {
      messages.push(msg);
    }

    // The fixture has: system(skip), file-history-snapshot(skip),
    // user, assistant, user(tool_result), assistant, assistant(tool_use),
    // user(tool_result rejected), assistant(tool_use), user(tool_result error),
    // malformed(skip)  = 8 messages
    assert.equal(messages.length, 8);

    // First message is the user text
    assert.equal(messages[0].type, 'user');
    assert.equal(messages[0].content.length, 1);
    assert.equal(messages[0].content[0].type, 'text');

    // Second message is assistant with thinking + text + tool_use
    assert.equal(messages[1].type, 'assistant');
    assert.equal(messages[1].content.length, 3);
    assert.equal(messages[1].sessionId, 'sess-001');
    assert.equal(messages[1].model, 'claude-opus-4-6');

    // Third message is user with tool_result
    assert.equal(messages[2].type, 'user');
    assert.equal(messages[2].content[0].type, 'tool_result');

    // Fourth message is assistant text response
    assert.equal(messages[3].type, 'assistant');
    assert.equal(messages[3].content.length, 1);
    assert.equal(messages[3].content[0].type, 'text');
  });
});

describe('parseTranscriptWithTitle (title extraction)', () => {
  const TEST_DIR = join(tmpdir(), `claude-monitor-parser-test-${Date.now()}`);

  beforeEach(() => {
    mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('returns customTitle from the fixture file', async () => {
    const { title } = await parseTranscriptWithTitle(FIXTURE_PATH);
    assert.equal(title, 'Read project index file');
  });

  it('returns null when no custom-title line exists', async () => {
    const filePath = join(TEST_DIR, 'no-title.jsonl');
    writeFileSync(filePath, JSON.stringify({
      type: 'user', uuid: 'u1', parentUuid: null,
      timestamp: '2026-01-01T00:00:00.000Z', sessionId: 'sess-1',
      message: { role: 'user', content: 'Hello' },
    }));
    const { title } = await parseTranscriptWithTitle(filePath);
    assert.equal(title, null);
  });

  it('returns the last title when multiple custom-title lines exist', async () => {
    const filePath = join(TEST_DIR, 'multi-title.jsonl');
    const lines = [
      JSON.stringify({ type: 'custom-title', customTitle: 'First title', sessionId: 'sess-1' }),
      JSON.stringify({
        type: 'user', uuid: 'u1', parentUuid: null,
        timestamp: '2026-01-01T00:00:00.000Z', sessionId: 'sess-1',
        message: { role: 'user', content: 'Hello' },
      }),
      JSON.stringify({ type: 'custom-title', customTitle: 'Renamed title', sessionId: 'sess-1' }),
    ].join('\n');
    writeFileSync(filePath, lines);
    const { title } = await parseTranscriptWithTitle(filePath);
    assert.equal(title, 'Renamed title');
  });

  it('returns null for empty or whitespace-only customTitle', async () => {
    const filePath = join(TEST_DIR, 'empty-title.jsonl');
    const lines = [
      JSON.stringify({ type: 'custom-title', customTitle: '   ', sessionId: 'sess-1' }),
    ].join('\n');
    writeFileSync(filePath, lines);
    const { title } = await parseTranscriptWithTitle(filePath);
    assert.equal(title, null);
  });

  it('returns null when customTitle field is missing', async () => {
    const filePath = join(TEST_DIR, 'missing-field.jsonl');
    writeFileSync(filePath, JSON.stringify({ type: 'custom-title', sessionId: 'sess-1' }));
    const { title } = await parseTranscriptWithTitle(filePath);
    assert.equal(title, null);
  });

  it('returns the last aiTitle when multiple ai-title lines exist', async () => {
    const filePath = join(TEST_DIR, 'multi-ai-title.jsonl');
    const lines = [
      JSON.stringify({ type: 'ai-title', aiTitle: 'First AI title', sessionId: 'sess-1', timestamp: '2026-01-01T00:00:00.000Z' }),
      JSON.stringify({
        type: 'user', uuid: 'u1', parentUuid: null,
        timestamp: '2026-01-01T00:00:00.000Z', sessionId: 'sess-1',
        message: { role: 'user', content: 'Hello' },
      }),
      JSON.stringify({ type: 'ai-title', aiTitle: 'Updated AI title', sessionId: 'sess-1', timestamp: '2026-01-01T00:01:00.000Z' }),
    ].join('\n');
    writeFileSync(filePath, lines);
    const { title } = await parseTranscriptWithTitle(filePath);
    assert.equal(title, 'Updated AI title');
  });

  it('prefers customTitle over a later ai-title (user rename wins regardless of order)', async () => {
    const filePath = join(TEST_DIR, 'custom-then-ai.jsonl');
    const lines = [
      JSON.stringify({ type: 'custom-title', customTitle: 'User renamed', sessionId: 'sess-1' }),
      JSON.stringify({ type: 'ai-title', aiTitle: 'AI generated', sessionId: 'sess-1', timestamp: '2026-01-01T00:01:00.000Z' }),
    ].join('\n');
    writeFileSync(filePath, lines);
    const { title } = await parseTranscriptWithTitle(filePath);
    assert.equal(title, 'User renamed');
  });

  it('returns null for whitespace-only aiTitle when it is the only candidate', async () => {
    const filePath = join(TEST_DIR, 'empty-ai-title.jsonl');
    const lines = [
      JSON.stringify({ type: 'ai-title', aiTitle: '   ', sessionId: 'sess-1', timestamp: '2026-01-01T00:00:00.000Z' }),
    ].join('\n');
    writeFileSync(filePath, lines);
    const { title } = await parseTranscriptWithTitle(filePath);
    assert.equal(title, null);
  });

  it('prefers customTitle even when the ai-title appears first in the file', async () => {
    const filePath = join(TEST_DIR, 'ai-then-custom.jsonl');
    const lines = [
      JSON.stringify({ type: 'ai-title', aiTitle: 'AI generated', sessionId: 'sess-1', timestamp: '2026-01-01T00:00:00.000Z' }),
      JSON.stringify({ type: 'custom-title', customTitle: 'User renamed', sessionId: 'sess-1' }),
    ].join('\n');
    writeFileSync(filePath, lines);
    const { title } = await parseTranscriptWithTitle(filePath);
    assert.equal(title, 'User renamed');
  });

  it('falls back to the aiTitle when the only customTitle is whitespace', async () => {
    const filePath = join(TEST_DIR, 'blank-custom-valid-ai.jsonl');
    const lines = [
      JSON.stringify({ type: 'custom-title', customTitle: '   ', sessionId: 'sess-1' }),
      JSON.stringify({ type: 'ai-title', aiTitle: 'AI generated', sessionId: 'sess-1', timestamp: '2026-01-01T00:00:00.000Z' }),
    ].join('\n');
    writeFileSync(filePath, lines);
    const { title } = await parseTranscriptWithTitle(filePath);
    assert.equal(title, 'AI generated');
  });
});
