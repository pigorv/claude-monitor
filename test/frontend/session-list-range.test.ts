import { describe, it, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import render from 'preact-render-to-string';
import { html } from 'htm/preact';
import {
  activeRangeQueryParams,
  activeRangeEmptyPhrase,
  EmptyRangeState,
  setActiveRange,
  RESET_FILTER_PARAMS,
} from '../../frontend/src/pages/SessionList.js';
import { parseActiveToken, resolveActiveRange } from '../../frontend/src/lib/active-range.js';
import type { ActiveRange } from '../../frontend/src/lib/active-range.js';
import { updateParams } from '../../frontend/src/lib/url-state.js';

// Fixed local "now" so preset resolution is deterministic.
const NOW = new Date(2026, 11, 18, 15, 30);

describe('activeRangeQueryParams', () => {
  it('sends active_from/active_to from resolveActiveRange for a preset token', () => {
    const r = parseActiveToken('7d');
    assert.ok(r);
    const { from, to } = resolveActiveRange(r, NOW);
    assert.deepEqual(activeRangeQueryParams(r, NOW), {
      active_from: from.toISOString(),
      active_to: to.toISOString(),
    });
    // Local midnights: 6 days back through the day after today.
    assert.equal(from.getTime(), new Date(2026, 11, 12).getTime());
    assert.equal(to.getTime(), new Date(2026, 11, 19).getTime());
  });

  it('sends local-midnight bounds for a custom range (to exclusive)', () => {
    const r = parseActiveToken('2026-11-01..2026-11-07');
    assert.ok(r);
    assert.deepEqual(activeRangeQueryParams(r, NOW), {
      active_from: new Date(2026, 10, 1).toISOString(),
      active_to: new Date(2026, 10, 8).toISOString(),
    });
  });

  it('sends neither param for an invalid, reversed or missing token', () => {
    assert.deepEqual(activeRangeQueryParams(parseActiveToken('bogus'), NOW), {});
    assert.deepEqual(activeRangeQueryParams(parseActiveToken('2026-11-07..2026-11-01'), NOW), {});
    assert.deepEqual(activeRangeQueryParams(parseActiveToken(null), NOW), {});
  });
});

describe('activeRangeEmptyPhrase', () => {
  const cases: Array<[ActiveRange, string]> = [
    [{ kind: 'preset', preset: 'today' }, 'today'],
    [{ kind: 'preset', preset: 'yesterday' }, 'yesterday'],
    [{ kind: 'preset', preset: '7d' }, 'in the last 7 days'],
    [{ kind: 'preset', preset: '30d' }, 'in the last 30 days'],
    [{ kind: 'custom', from: '2026-11-01', to: '2026-11-07' }, 'in Nov 1 – Nov 7'],
    [{ kind: 'custom', from: '2026-11-01', to: '2026-11-01' }, 'on Nov 1'],
  ];
  for (const [r, expected] of cases) {
    it(`${r.kind === 'preset' ? r.preset : `${r.from}..${r.to}`} → "${expected}"`, () => {
      assert.equal(activeRangeEmptyPhrase(r, NOW), expected);
    });
  }
});

describe('EmptyRangeState', () => {
  it('renders the range phrase and an "Any time" button', () => {
    const out = render(html`<${EmptyRangeState}
      range=${{ kind: 'preset', preset: '7d' }}
      query=""
      onClear=${() => {}}
    />`);
    assert.match(out, /class="empty-range"/);
    assert.match(out, /No sessions active in the last 7 days<\/div>/);
    assert.doesNotMatch(out, /match/);
    assert.match(out, /<button class="btn btn-secondary">Any time<\/button>/);
  });

  it('mentions the search term when q is set', () => {
    const out = render(html`<${EmptyRangeState}
      range=${{ kind: 'preset', preset: 'today' }}
      query="migration"
      onClear=${() => {}}
    />`);
    assert.match(out, /No sessions active today match “migration”/);
  });

  it('says other filters apply when a model or project filter is set', () => {
    const view = (query: string) => render(html`<${EmptyRangeState}
      range=${{ kind: 'preset', preset: 'today' }}
      query=${query}
      filtered=${true}
      onClear=${() => {}}
    />`);
    assert.match(view(''), /No sessions active today match your other filters/);
    assert.match(view('migration'), /No sessions active today match “migration” and your other filters/);
  });

  it('wires the button to onClear', () => {
    let cleared = 0;
    const vnode = EmptyRangeState({
      range: { kind: 'preset', preset: 'yesterday' },
      query: '',
      onClear: () => { cleared++; },
    }) as any;
    // Find the <button> vnode and invoke its click handler.
    const find = (n: any): any => {
      if (!n || typeof n !== 'object') return null;
      if (Array.isArray(n)) { for (const c of n) { const f = find(c); if (f) return f; } return null; }
      if (n.type === 'button') return n;
      return find(n.props?.children);
    };
    const btn = find(vnode);
    assert.ok(btn, 'button rendered');
    btn.props.onClick();
    assert.equal(cleared, 1);
  });
});

describe('Active range URL writes', () => {
  let originals: Record<string, unknown>;
  let currentHash: string;
  let replaceStateCalls: number;
  let pushStateCalls: number;
  const setItemCalls: string[] = [];

  beforeEach(() => {
    currentHash = '#/';
    replaceStateCalls = 0;
    pushStateCalls = 0;
    setItemCalls.length = 0;
    const g = globalThis as any;
    originals = {
      location: g.location, history: g.history, window: g.window,
      HashChangeEvent: g.HashChangeEvent, localStorage: g.localStorage,
    };
    const write = (url: string) => {
      const i = url.indexOf('#');
      currentHash = i >= 0 ? url.slice(i) : '';
    };
    g.location = {
      get hash() { return currentHash; },
      set hash(v: string) { currentHash = v; },
      pathname: '/',
      search: '',
    };
    g.history = {
      pushState: (_s: unknown, _t: string, url: string) => { pushStateCalls++; write(url); },
      replaceState: (_s: unknown, _t: string, url: string) => { replaceStateCalls++; write(url); },
    };
    g.window = { dispatchEvent: () => true };
    g.HashChangeEvent = class extends Event {};
    g.localStorage = {
      getItem: () => null,
      setItem: (k: string) => { setItemCalls.push(k); },
      removeItem: () => {},
    };
  });

  afterEach(() => {
    const g = globalThis as any;
    for (const [k, v] of Object.entries(originals)) g[k] = v;
  });

  it('setActiveRange writes active=<token> with replace semantics, keeping other params', () => {
    currentHash = '#/?model=opus&q=foo';
    setActiveRange({ kind: 'preset', preset: '7d' });
    const params = new URLSearchParams(currentHash.split('?')[1]);
    assert.equal(params.get('active'), '7d');
    assert.equal(params.get('model'), 'opus');
    assert.equal(params.get('q'), 'foo');
    assert.equal(replaceStateCalls, 1);
    assert.equal(pushStateCalls, 0);
  });

  it('setActiveRange writes a custom range as absolute dates', () => {
    setActiveRange({ kind: 'custom', from: '2026-11-01', to: '2026-11-07' });
    const params = new URLSearchParams(currentHash.split('?')[1]);
    assert.equal(params.get('active'), '2026-11-01..2026-11-07');
  });

  it('setActiveRange(null) drops only active', () => {
    currentHash = '#/?model=opus&active=today';
    setActiveRange(null);
    assert.equal(currentHash, '#/?model=opus');
  });

  it('never writes the range to localStorage', () => {
    setActiveRange({ kind: 'preset', preset: '30d' });
    setActiveRange(null);
    assert.deepEqual(setItemCalls, []);
  });

  it('Clear filters params remove active from the URL', () => {
    currentHash = '#/?model=opus&active=2026-11-01..2026-11-07&q=x';
    updateParams(RESET_FILTER_PARAMS, 'replace');
    assert.equal(currentHash, '#/');
  });
});
