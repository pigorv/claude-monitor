import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NO_COMPARISON,
  requestComparison,
  shownSimulation,
  type CacheTtlState,
} from '../../frontend/src/lib/cache-ttl-state.js';
import type { CacheTtlComparison } from '../../src/shared/types.js';

const RESULT: CacheTtlComparison = {
  status: 'ok',
  actual_ttl: '1h',
  mixed: false,
  actual_cost: 8.1,
  simulated_cost: 9.51,
  agents_cost: 0.64,
  diff: 1.41,
  diff_pct: 17.4,
  verdict: 'keep',
  turns: [],
};

const LOADING: CacheTtlState = { loading: true, error: null, result: null, selected: null };

describe('requestComparison', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Starts a request whose response the test settles by hand. */
  function start() {
    let respond!: (res: Response) => void;
    let fail!: (err: unknown) => void;
    const fetchMock = vi.fn((_url: string) => new Promise<Response>((resolve, reject) => {
      respond = resolve;
      fail = reject;
    }));
    vi.stubGlobal('fetch', fetchMock);
    const states: CacheTtlState[] = [];
    const cancel = requestComparison('abc', (state) => states.push(state));
    return { fetchMock, states, cancel, respond, fail };
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('loads, then reports the result on the actual TTL', async () => {
    const { fetchMock, states, respond } = start();
    expect(fetchMock.mock.calls).toEqual([['/api/sessions/abc/cache-ttl']]);
    expect(states).toEqual([LOADING]);

    respond(Response.json(RESULT));
    await settle();
    expect(states.slice(1)).toEqual([{ ...NO_COMPARISON, result: RESULT }]);
  });

  it('reports a server error without the raw response', async () => {
    const { states, respond } = start();
    respond(Response.json({ error: 'Internal server error', message: 'boom' }, { status: 500 }));
    await settle();
    expect(states.slice(1)).toEqual([{ ...NO_COMPARISON, error: 'the server returned an error (500)' }]);
  });

  it('reports an unreachable server', async () => {
    const { states, fail } = start();
    fail(new TypeError('Failed to fetch'));
    await settle();
    expect(states[1].error).toBe("no response from claude-monitor. Check that it's still running");
  });

  it('reports an unreadable response', async () => {
    const { states, respond } = start();
    respond(new Response('<html>'));
    await settle();
    expect(states[1].error).toBe("the server's response couldn't be read");
  });

  it('ignores a result or an error that arrives after cancelling', async () => {
    const late = start();
    late.cancel();
    late.respond(Response.json(RESULT));
    await settle();
    expect(late.states).toEqual([LOADING]);

    const failed = start();
    failed.cancel();
    failed.fail(new TypeError('Failed to fetch'));
    await settle();
    expect(failed.states).toEqual([LOADING]);
  });
});

describe('shownSimulation', () => {
  const state = (overrides: Partial<CacheTtlState>): CacheTtlState => ({ ...NO_COMPARISON, result: RESULT, ...overrides });

  it('simulates only while the other TTL is selected', () => {
    expect(shownSimulation(NO_COMPARISON)).toBeNull();
    expect(shownSimulation(state({}))).toBeNull();
    expect(shownSimulation(state({ selected: '1h' }))).toBeNull();
    expect(shownSimulation(state({ selected: '5m' }))).toEqual({ simulated: '5m', actual: '1h', turns: RESULT.turns });
  });

  it('keeps the same turns array between calls, so the chart is not rebuilt', () => {
    expect(shownSimulation(state({ selected: '5m' }))?.turns).toBe(RESULT.turns);
  });

  it('never simulates an unavailable comparison', () => {
    const result: CacheTtlComparison = { ...RESULT, status: 'unavailable', reason: 'totals_mismatch' };
    expect(shownSimulation(state({ result, selected: '5m' }))).toBeNull();
  });
});
