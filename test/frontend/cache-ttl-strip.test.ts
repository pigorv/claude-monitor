import { afterEach, describe, expect, it, vi } from 'vitest';
import render from 'preact-render-to-string';
import { html } from 'htm/preact';
import { fetchCacheTtl } from '../../frontend/src/api/client.js';
import { CacheTtlStrip, ttlForKey } from '../../frontend/src/components/CacheTtlStrip.js';
import type { CacheTtlComparison, CacheTtlMarker, CacheTtlTurn } from '../../src/shared/types.js';

type Props = Parameters<typeof CacheTtlStrip>[0];

function turns(marker: CacheTtlMarker, count: number): CacheTtlTurn[] {
  return Array.from({ length: count }, () => ({
    started_at: '2026-01-15T10:20:00Z',
    ended_at: '2026-01-15T10:20:05Z',
    prev_started_at: '2026-01-15T10:00:00Z',
    gap_ms: 1_200_000,
    marker,
    simulated_cache_read: 0,
    tokens_moved: 1000,
    cost_delta: 0.01,
  }));
}

/** A 1h session that would cost more on 5m. */
const KEEP: CacheTtlComparison = {
  status: 'ok',
  actual_ttl: '1h',
  mixed: false,
  actual_cost: 8.1,
  simulated_cost: 9.51,
  agents_cost: 0.64,
  diff: 1.41,
  diff_pct: 17.4,
  verdict: 'keep',
  turns: [...turns('expired', 8), ...turns('expired_both', 2)],
};

const SWITCH: CacheTtlComparison = {
  ...KEEP, simulated_cost: 6.26, diff: -1.84, diff_pct: 22.4, verdict: 'switch',
};

const UNPRICED: CacheTtlComparison = {
  ...KEEP,
  actual_cost: null, simulated_cost: null, agents_cost: null, diff: null, diff_pct: null, verdict: null,
};

const UNAVAILABLE: CacheTtlComparison = {
  ...UNPRICED, status: 'unavailable', actual_ttl: null, turns: [],
};

function props(overrides: Partial<Props> = {}): Props {
  return {
    transcriptExists: true,
    loading: false,
    error: null,
    result: null,
    selected: null,
    onCompare: () => {},
    onSelect: () => {},
    ...overrides,
  };
}

function strip(overrides: Partial<Props> = {}): string {
  return render(html`<${CacheTtlStrip} ...${props(overrides)} />`);
}

/** Visible text: no tags, and without the hidden help text. */
function text(out: string): string {
  return out
    .replace(/<span id="ttl-help"[^>]*>.*?<\/span>/, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/\s+/g, ' ')
    .trim();
}

function statusText(out: string): string {
  return text(/<div class="ttl-status" role="status">(.*?)<\/div>/.exec(out)?.[1] ?? 'NO STATUS REGION');
}

function radio(out: string, ttl: string): string {
  const tag = out.match(/<button[^>]*>/g)?.find((b) => b.includes(`data-ttl="${ttl}"`));
  if (!tag) throw new Error(`no ${ttl} radio in ${out}`);
  return tag;
}

function compareButton(out: string): string {
  return /<button[^>]*ttl-compare-btn[^>]*>/.exec(out)?.[0] ?? '';
}

// There is no DOM here, so find an element's props in the vnode tree to call its handlers.
function findProps(node: any, match: (p: any) => boolean): any {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findProps(child, match);
      if (found) return found;
    }
    return null;
  }
  if (!node?.props) return null;
  return match(node.props) ? node.props : findProps(node.props.children, match);
}

describe('CacheTtlStrip before a comparison', () => {
  it('shows only the label and the button', () => {
    const out = strip();
    expect(text(out)).toBe('Cache TTL Compare 5m / 1h');
    expect(compareButton(out)).not.toContain('disabled');
    expect(out).not.toContain('radiogroup');
  });

  it('explains the comparison in the label tooltip', () => {
    const title = /class="ttl-label" title="([^"]*)"/.exec(strip())?.[1];
    expect(title).toContain('main conversation');
    expect(title).toContain('estimates');
    expect(title).toContain('this session only');
  });

  it('calls onCompare when the button is pressed', () => {
    const onCompare = vi.fn();
    findProps(CacheTtlStrip(props({ onCompare })), (p) => p.class?.includes('ttl-compare-btn')).onClick();
    expect(onCompare).toHaveBeenCalledOnce();
  });

  it.each([
    ['is known to be missing', { transcriptExists: false }],
    ['vanished after the page loaded', { result: { ...UNAVAILABLE, reason: 'transcript_missing' as const } }],
  ])('disables the button when the transcript %s', (_name, overrides) => {
    const out = strip(overrides);
    expect(compareButton(out)).toContain('disabled');
    expect(statusText(out)).toBe("Transcript expired, so the comparison isn't available for this session");
    expect(out).not.toMatch(/re-?import/i);
    expect(out).not.toContain('radiogroup');
  });

  it('shows a loading state', () => {
    const out = strip({ loading: true });
    expect(compareButton(out)).toContain('disabled');
    expect(statusText(out)).toBe('Comparing TTLs…');
  });

  it('shows a request error and lets the button be pressed again', () => {
    const out = strip({ error: 'API 500: boom' });
    expect(compareButton(out)).not.toContain('disabled');
    expect(text(/role="alert">.*$/.exec(out)![0])).toContain('API 500: boom');
  });

  it('hides the previous error while retrying', () => {
    expect(strip({ loading: true, error: 'API 500: boom' })).not.toContain('role="alert"');
  });
});

describe('CacheTtlStrip switch', () => {
  it('starts on the TTL that was used and labels it "actual"', () => {
    const out = strip({ result: KEEP });
    expect(out).toMatch(/role="radiogroup" aria-label="Cache TTL"/);
    expect(radio(out, '1h')).toContain('role="radio"');
    expect(radio(out, '1h')).toContain('aria-checked="true"');
    expect(radio(out, '5m')).toContain('aria-checked="false"');
    expect(text(out)).toContain('5m1h actual');
    expect(out).not.toContain('disabled');
    expect(out).not.toContain('ttl-estimate');
    expect(compareButton(out)).toBe('');
  });

  it('labels the TTL "mostly" when both were used', () => {
    const out = strip({ result: { ...KEEP, mixed: true } });
    expect(text(out)).toContain('5m1h mostly');
    expect(text(out)).not.toContain('actual');
  });

  it('moves the selection, but not the "actual" label, to the selected TTL', () => {
    const out = strip({ result: KEEP, selected: '5m' });
    expect(radio(out, '5m')).toContain('aria-checked="true"');
    expect(radio(out, '1h')).toContain('aria-checked="false"');
    expect(text(out)).toContain('5m1h actual');
  });

  it('keeps only the selected option in the tab order', () => {
    const out = strip({ result: KEEP, selected: '5m' });
    expect(radio(out, '5m')).toContain('tabindex="0"');
    expect(radio(out, '1h')).toContain('tabindex="-1"');
  });

  it('selects an option on click', () => {
    const onSelect = vi.fn();
    const tree = CacheTtlStrip(props({ result: KEEP, onSelect }));
    findProps(tree, (p) => p['data-ttl'] === '5m').onClick();
    expect(onSelect).toHaveBeenCalledWith('5m');
  });

  it('maps arrow keys to the other option and ignores other keys', () => {
    for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
      expect(ttlForKey('5m', key)).toBe('1h');
      expect(ttlForKey('1h', key)).toBe('5m');
    }
    expect(ttlForKey('5m', 'Tab')).toBeNull();
    expect(ttlForKey('5m', 'Enter')).toBeNull();
  });

  it('selects and focuses the other option on an arrow key', () => {
    const onSelect = vi.fn();
    const focus = vi.fn();
    const querySelector = vi.fn(() => ({ focus }));
    const preventDefault = vi.fn();
    const group = findProps(CacheTtlStrip(props({ result: KEEP, onSelect })), (p) => p.role === 'radiogroup');

    group.onKeyDown({ key: 'ArrowLeft', preventDefault, currentTarget: { querySelector } });
    expect(onSelect).toHaveBeenCalledWith('5m');
    expect(querySelector).toHaveBeenCalledWith('[data-ttl="5m"]');
    expect(focus).toHaveBeenCalledOnce();
    expect(preventDefault).toHaveBeenCalledOnce();

    // Browser shortcuts such as Alt+Left (back) are left alone.
    group.onKeyDown({ key: 'ArrowLeft', altKey: true, preventDefault, currentTarget: { querySelector } });
    expect(onSelect).toHaveBeenCalledOnce();
    expect(preventDefault).toHaveBeenCalledOnce();
  });
});

describe('CacheTtlStrip verdict', () => {
  it.each<[string, CacheTtlComparison, string]>([
    ['keep', KEEP, 'Keep 1h: 5m would cost ~$1.41 more (+17%)'],
    ['switch', SWITCH, 'Consider 5m: would save ~$1.84 (22%)'],
    [
      'switch from 5m',
      { ...SWITCH, actual_ttl: '5m' },
      'Consider 1h: would save ~$1.84 (22%)',
    ],
    [
      'no_difference, cheaper',
      { ...KEEP, verdict: 'no_difference', diff: -0.14, diff_pct: 3.2 },
      'No real difference: 5m would cost ~$0.14 less (3%)',
    ],
    [
      'no_difference, dearer',
      { ...KEEP, verdict: 'no_difference', diff: 0.05, diff_pct: 0.2 },
      'No real difference: 5m would cost ~$0.05 more (<1%)',
    ],
    [
      'no_difference, under a cent',
      { ...KEEP, verdict: 'no_difference', diff: 0.004, diff_pct: 0.05 },
      'No real difference: 5m would cost <$0.01 more (<1%)',
    ],
    [
      'no_difference, identical',
      { ...KEEP, verdict: 'no_difference', diff: 0, diff_pct: 0 },
      'No real difference: 5m would cost the same',
    ],
  ])('%s', (_name, result, expected) => {
    const out = strip({ result });
    expect(statusText(out)).toBe(expected);
    expect(out).toContain(`class="ttl-note ${result.verdict}"`);
  });

  it('stays the same when the other TTL is selected', () => {
    expect(statusText(strip({ result: KEEP, selected: '5m' }))).toBe(statusText(strip({ result: KEEP })));
  });
});

describe('CacheTtlStrip estimate row', () => {
  function estimate(result: CacheTtlComparison): string {
    const selected = result.actual_ttl === '1h' ? '5m' : '1h';
    return text(/<div class="ttl-estimate">.*$/.exec(strip({ result, selected }))?.[0] ?? '');
  }

  it('shows both costs, the difference, the pauses and sub-agents as billed', () => {
    const row = estimate(KEEP);
    expect(row).toMatch(/^Estimate/);
    expect(row).toContain('Simulated 5m~$9.51');
    expect(row).toContain('Actual 1h$8.10');
    expect(row).toContain('Difference+$1.41 (+17%)');
    expect(row).toContain('8 additional pauses would have outlived the cache · sub-agents $0.64 as billed');
  });

  it('shows a saving as negative', () => {
    expect(estimate(SWITCH)).toContain('Difference−$1.84 (−22%)');
  });

  it('counts avoided expiries when simulating 1h', () => {
    const result: CacheTtlComparison = {
      ...SWITCH, actual_ttl: '5m', turns: [...turns('kept', 3), ...turns('expired_both', 1)],
    };
    expect(estimate(result)).toContain('3 expiries avoided');
    expect(estimate({ ...result, turns: turns('kept', 1) })).toContain('1 expiry avoided');
    expect(estimate({ ...result, turns: [] })).toContain('No expiries avoided');
  });

  it('uses the singular for one pause', () => {
    expect(estimate({ ...KEEP, turns: turns('expired', 1) })).toContain('1 additional pause would have outlived the cache');
    expect(estimate({ ...KEEP, turns: [] })).toContain('No additional pauses would have outlived the cache');
  });

  it('leaves out sub-agents that cost nothing', () => {
    expect(estimate({ ...KEEP, agents_cost: 0 })).not.toContain('sub-agents');
    expect(estimate({ ...KEEP, agents_cost: null })).not.toContain('sub-agents');
  });

  it('never shows a non-zero amount as $0.00', () => {
    const row = estimate({
      ...KEEP, actual_cost: 0.004, simulated_cost: 0.006, agents_cost: 0.001, diff: 0.002, diff_pct: 50,
    });
    expect(row).not.toContain('$0.00');
    expect(row).toContain('Difference<$0.01 (+50%)');
    expect(row).toContain('sub-agents <$0.01 as billed');
  });
});

describe('CacheTtlStrip without a usable verdict', () => {
  it.each([
    ['ttl_unknown', "Can't compare TTLs: this transcript doesn't record which TTL was used"],
    ['no_cache_writes', "Nothing to compare: this session didn't write to the cache"],
  ] as const)('%s disables the switch, selects nothing and gives the reason', (reason, expected) => {
    const out = strip({ result: { ...UNAVAILABLE, reason } });
    for (const ttl of ['5m', '1h']) {
      expect(radio(out, ttl)).toContain('disabled');
      expect(radio(out, ttl)).toContain('aria-checked="false"');
    }
    expect(statusText(out)).toBe(expected);
    expect(text(out)).not.toMatch(/actual|mostly/);
    expect(out).not.toMatch(/re-?import/i);
  });

  it('totals_mismatch keeps the button, so an active session can be compared again', () => {
    const onCompare = vi.fn();
    const overrides = {
      result: { ...UNAVAILABLE, reason: 'totals_mismatch' as const, actual_ttl: '1h' as const },
      onCompare,
    };
    const out = strip(overrides);
    expect(compareButton(out)).not.toBe('');
    expect(compareButton(out)).not.toContain('disabled');
    expect(out).not.toContain('radiogroup');
    expect(statusText(out)).toBe(
      "Can't compare yet: the transcript has changed since it was imported. If this session is still running, try again in about 15 seconds. Otherwise re-import from Settings",
    );
    expect(out).toContain('href="#/settings"');
    expect(out).not.toContain('ttl-estimate');

    findProps(CacheTtlStrip(props(overrides)), (p) => p.class?.includes('ttl-compare-btn')).onClick();
    expect(onCompare).toHaveBeenCalledOnce();
  });

  it('keeps the switch working without costs when the model has no price', () => {
    const out = strip({ result: UNPRICED, selected: '5m' });
    expect(out).not.toContain('disabled');
    expect(statusText(out)).toBe('No price for this model: the chart can be simulated, but not the cost');
    expect(text(out)).toContain('Estimate8 additional pauses would have outlived the cache');
    expect(text(out)).not.toContain('$');
  });
});

describe('fetchCacheTtl', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('requests the comparison for the session', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(KEEP)));
    vi.stubGlobal('fetch', fetchMock);
    expect(await fetchCacheTtl('a/b')).toEqual(KEEP);
    expect(fetchMock).toHaveBeenCalledWith('/api/sessions/a%2Fb/cache-ttl');
  });

  it('rejects when the request fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('boom', { status: 500 })));
    await expect(fetchCacheTtl('abc')).rejects.toThrow('API 500: boom');
  });
});
