import { afterEach, describe, expect, it, vi } from 'vitest';
import render from 'preact-render-to-string';
import { html } from 'htm/preact';
import { ChartLegend, TokenChart } from '../../frontend/src/components/TokenChart.js';
import { CHART } from '../../frontend/src/lib/chart-palette.js';
import type { ShownSimulation } from '../../frontend/src/lib/cache-ttl-state.js';
import type { CacheTtlMarker, CacheTtlTurn, TokenDataPoint } from '../../src/shared/types.js';

const TODAY = ['Context %', 'Cache read', 'Warning', 'Danger', '|', 'Compaction'];

function legend(simulation: ShownSimulation | null): string {
  return render(html`<${ChartLegend} simulation=${simulation} />`);
}

/** Legend labels in order, including the separator. */
function labels(out: string): string[] {
  return out
    .replace(/<[^>]+>/g, '\n')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

function simulation(simulated: '5m' | '1h', markers: CacheTtlMarker[]): ShownSimulation {
  const turns = markers.map((marker): CacheTtlTurn => ({
    started_at: '2026-01-15T10:20:00Z',
    ended_at: '2026-01-15T10:20:05Z',
    prev_started_at: '2026-01-15T10:00:00Z',
    gap_ms: 1_200_000,
    marker,
    simulated_cache_read: 0,
    tokens_moved: 1000,
    cost_delta: 0.01,
  }));
  return { simulated, actual: simulated === '5m' ? '1h' : '5m', turns };
}

describe('ChartLegend', () => {
  it("is today's legend without a simulation", () => {
    const out = legend(null);
    expect(labels(out)).toEqual(TODAY);
    expect(out).toContain('class="chart-legend"');
    expect(out).toContain(`background:${CHART.tealCursorFill}`);
  });

  it('names both lines and one entry per marker type when simulating 5m', () => {
    const out = legend(simulation('5m', ['expired_both', 'expired', 'expired']));
    expect(labels(out)).toEqual([
      'Context %', 'Cache read (simulated 5m)', 'Actual 1h', 'Warning', 'Danger', '|', 'Compaction',
      '5m cache expired', 'Expired on both',
    ]);
    expect(out).toContain('class="chart-legend simulated"');
  });

  it('names the kept marker when simulating 1h', () => {
    expect(labels(legend(simulation('1h', ['kept'])))).toEqual([
      'Context %', 'Cache read (simulated 1h)', 'Actual 5m', 'Warning', 'Danger', '|', 'Compaction', 'Kept by 1h',
    ]);
  });

  it('has no marker entries when no turn is affected', () => {
    expect(labels(legend(simulation('5m', []))).at(-1)).toBe('Compaction');
  });
});

describe('TokenChart before a comparison', () => {
  afterEach(() => vi.unstubAllGlobals());

  const point: TokenDataPoint = {
    timestamp: '2026-01-15T10:00:00Z',
    input_tokens: 100,
    output_tokens: 50,
    cache_read_tokens: 10,
    cache_write_tokens: 0,
    context_pct: 20,
    event_type: 'assistant_message',
    is_compaction: false,
  };

  function chart(props: Record<string, unknown> = {}): string {
    return render(html`<${TokenChart} timeline=${[point]} model="claude-opus-4-6" session=${{ id: 'abc' }} ...${props} />`);
  }

  it("shows the compare button between the card header and body, with today's legend and no request", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const out = chart();

    const positions = ['context-card-header', 'ttl-strip', 'context-card-body'].map((c) => out.indexOf(`class="${c}"`));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(out).toContain('Compare 5m / 1h');
    expect(out).not.toContain('ttl-seg');
    expect(out).not.toContain('ttl-estimate');
    expect(out).toContain(legend(null));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('disables the button only when the transcript is gone', () => {
    const button = (out: string) => /<button[^>]*ttl-compare-btn[^>]*>/.exec(out)?.[0];
    expect(button(chart())).not.toMatch(/\bdisabled/);
    expect(button(chart({ transcriptExists: false }))).toMatch(/\bdisabled/);
  });

  it('still shows only a message for an empty timeline', () => {
    expect(chart({ timeline: [] })).toBe('<div class="status-text">No token data available for this session.</div>');
  });
});
