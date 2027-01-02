import { afterEach, describe, expect, it, vi } from 'vitest';
import type uPlot from 'uplot';
import {
  buildChartData,
  buildChartOpts,
  formatPause,
  simulateCacheRead,
  simulationPlugin,
  simulationTooltipHtml,
  tooltipPlugin,
  transformTimeline,
  type ChartSimulation,
} from '../../frontend/src/lib/chart-config.js';
import { CHART } from '../../frontend/src/lib/chart-palette.js';
import type { CacheTtlTurn, TokenDataPoint } from '../../src/shared/types.js';

const THRESHOLDS = { model: 'test', autoCompactPct: 80, warningPct: 65, dangerPct: 75, maxTokens: 200_000 };

const at = (time: string) => `2026-01-15T${time}Z`;
const sec = (time: string) => Date.parse(at(time)) / 1000;

function point(time: string, cacheRead: number, extra: Partial<TokenDataPoint> = {}): TokenDataPoint {
  return {
    timestamp: at(time),
    input_tokens: 3,
    output_tokens: 100,
    cache_read_tokens: cacheRead,
    cache_write_tokens: 1000,
    context_pct: ((cacheRead + 1003) / 200_000) * 100,
    event_type: 'assistant_message',
    is_compaction: false,
    ...extra,
  };
}

function turn(extra: Partial<CacheTtlTurn> = {}): CacheTtlTurn {
  return {
    started_at: at('10:37:00.000'),
    ended_at: at('10:37:10.000'),
    prev_started_at: at('10:00:00.000'),
    gap_ms: 37 * 60_000,
    marker: 'expired',
    simulated_cache_read: 0,
    tokens_moved: 107_400,
    cost_delta: 0.37,
    ...extra,
  };
}

// Points 1 and 2 sit exactly on the first and last line of turn()
const TIMELINE = [
  point('10:00:00.000', 100_000),
  point('10:37:00.000', 107_400),
  point('10:37:10.000', 107_400),
  point('10:37:10.001', 110_000),
];
const DATA = transformTimeline(TIMELINE, THRESHOLDS.maxTokens);
const simulate = (...turns: CacheTtlTurn[]) => simulateCacheRead(DATA, turns, THRESHOLDS.maxTokens);

afterEach(() => vi.unstubAllGlobals());

describe('simulateCacheRead', () => {
  it('changes only the points between started_at and ended_at, inclusive', () => {
    const affected = turn({ simulated_cache_read: 20_000 });
    const sim = simulate(affected);

    expect(sim.cacheReadTokens).toEqual([100_000, 20_000, 20_000, 110_000]);
    expect(sim.cacheReadPct).toEqual([DATA.cacheReadPct[0], 10, 10, DATA.cacheReadPct[3]]);
    expect([...sim.turnByIndex]).toEqual([[1, affected], [2, affected]]);
  });

  it('does not modify the actual chart data', () => {
    const before = structuredClone(DATA);
    simulate(turn());
    expect(DATA).toEqual(before);
  });

  it('puts the marker on the first chart point, which can be later than started_at', () => {
    const [marker] = simulate(turn({ started_at: at('10:36:30.000'), simulated_cache_read: 20_000 })).markers;
    expect(marker).toEqual({
      kind: 'expired',
      pauseStart: sec('10:00:00.000'),
      time: sec('10:37:00.000'),
      pct: 10,
      gapMs: 37 * 60_000,
    });
  });

  it('keeps a marker for a turn without chart points', () => {
    const sim = simulate(turn({
      started_at: at('10:20:00.000'),
      ended_at: at('10:20:05.000'),
      simulated_cache_read: 40_000,
    }));
    expect(sim.markers[0]).toMatchObject({ time: sec('10:20:00.000'), pct: 20 });
    expect(sim.turnByIndex.size).toBe(0);
    expect(sim.cacheReadTokens).toEqual(DATA.cacheReadTokens);
  });

  it('returns the actual values when no turn is affected', () => {
    const sim = simulate();
    expect(sim.cacheReadPct).toEqual(DATA.cacheReadPct);
    expect(sim.markers).toEqual([]);
  });
});

describe('chart data and options', () => {
  it('match the chart without a simulation', () => {
    const opts = buildChartOpts(DATA, THRESHOLDS, 800, 220);

    expect(buildChartData(DATA)).toEqual([DATA.timestamps, DATA.contextPct, DATA.cacheReadPct]);
    expect(opts.series.map((s) => s.label)).toEqual([undefined, 'Context %', 'Cache Read']);
    expect(opts.series[2]).toEqual({
      label: 'Cache Read',
      stroke: CHART.tealSeriesStroke,
      width: 1,
      fill: CHART.tealSeriesFill,
      points: { show: false },
    });
    expect(opts.plugins).toHaveLength(5);
    expect(opts.plugins!.some((p) => p.hooks.drawClear)).toBe(false);
  });

  it('add a dashed, unfilled actual series and one plugin with a simulation', () => {
    const sim = simulate(turn());
    const opts = buildChartOpts(DATA, THRESHOLDS, 800, 220, sim);
    const data = buildChartData(DATA, sim);

    expect(data).toEqual([DATA.timestamps, DATA.contextPct, sim.cacheReadPct, DATA.cacheReadPct]);
    expect(opts.series).toHaveLength(data.length);
    expect(opts.series[3]).toMatchObject({ label: 'Actual cache read', dash: [3, 3] });
    expect(opts.series[3].fill).toBeUndefined();
    expect(opts.plugins).toHaveLength(6);
  });

  it('leave the context line and the scales unchanged', () => {
    const today = buildChartOpts(DATA, THRESHOLDS, 800, 220);
    const simulated = buildChartOpts(DATA, THRESHOLDS, 800, 220, simulate(turn()));
    expect(simulated.series[1]).toEqual(today.series[1]);
    expect(simulated.scales).toEqual(today.scales);
  });
});

describe('formatPause', () => {
  it.each([
    [5 * 60_000 + 1000, '5m'],
    [11 * 60_000, '11m'],
    [59 * 60_000 + 40_000, '1h'],
    [84 * 60_000, '1h 24m'],
    [119 * 60_000 + 40_000, '2h'],
    [26 * 3_600_000, '26h'],
  ])('%d ms → %s', (ms, expected) => {
    expect(formatPause(ms)).toBe(expected);
  });
});

describe('simulationTooltipHtml', () => {
  const text = (extra: Partial<CacheTtlTurn>) =>
    simulationTooltipHtml(turn(extra)).replace(/<\/div>/g, '\n').replace(/<[^>]+>/g, '').trim().split('\n');

  it('describes an expired cache', () => {
    expect(text({})).toEqual([
      '5m cache expired · ~37m idle',
      '107.4K re-written at 5m rate',
      '+$0.37 est. on this turn',
    ]);
  });

  it('describes a cache kept by 1h, with the saving', () => {
    expect(text({ marker: 'kept', gap_ms: 24 * 60_000, tokens_moved: 89_100, cost_delta: -0.31 })).toEqual([
      'Kept by 1h · ~24m idle',
      '89.1K read instead of re-written',
      '−$0.31 est. on this turn',
    ]);
  });

  it('describes a pause over 1h without a tokens line', () => {
    expect(text({ marker: 'expired_both', gap_ms: 84 * 60_000, tokens_moved: 0, cost_delta: -0.12 })).toEqual([
      'Expired on both · ~1h 24m idle',
      '−$0.12 est. on this turn',
    ]);
  });

  it('leaves out the $ line without a price', () => {
    expect(text({ cost_delta: null })).toEqual([
      '5m cache expired · ~37m idle',
      '107.4K re-written at 5m rate',
    ]);
  });

  it.each([
    [0.004, '&lt;$0.01'],
    [-0.0099, '&lt;$0.01'],
    [-1e-17, '&lt;$0.01'],
    [0.01, '+$0.01'],
    [0.30000000000000004, '+$0.30'],
    [0, '$0.00'],
    [-0, '$0.00'],
  ])('formats a change of %d as %s', (cost_delta, expected) => {
    expect(text({ cost_delta }).at(-1)).toBe(`${expected} est. on this turn`);
  });

  it('uses the marker colour for the tokens line', () => {
    expect(simulationTooltipHtml(turn())).toContain(`background:${CHART.amberExpired}`);
    expect(simulationTooltipHtml(turn({ marker: 'kept' }))).toContain(`background:${CHART.teal}`);
  });
});

describe('tooltipPlugin', () => {
  /** Tooltip HTML when hovering chart point `idx`. */
  function hover(idx: number, simulation?: ChartSimulation, data = DATA): string {
    const el = { style: {}, innerHTML: '', offsetWidth: 220, offsetHeight: 140 };
    vi.stubGlobal('document', { createElement: () => el });
    const u = {
      cursor: { idx, left: 100, top: 100 },
      over: { appendChild: () => {}, clientHeight: 180, getBoundingClientRect: () => ({ width: 800 }) },
    } as unknown as uPlot;
    const { init, setCursor } = tooltipPlugin(data, THRESHOLDS, simulation).hooks as Record<string, ((u: uPlot) => void)[]>;
    init[0](u);
    setCursor[0](u);
    return el.innerHTML;
  }

  it('shows only the actual cache read without a simulation', () => {
    const html = hover(1);
    expect(html).toContain('Cache read: 107.4K</div>');
    expect(html).not.toMatch(/tt-sim|tt-actual/);
  });

  it('shows the simulated cache read, the actual one struck through, and the lines on every point of the turn', () => {
    const affected = turn();
    const sim = simulate(affected);
    for (const idx of [1, 2]) {
      const html = hover(idx, sim);
      expect(html).toContain('Cache read: 0 <s class="tt-actual">107.4K</s></div>');
      expect(html).toContain(simulationTooltipHtml(affected));
    }
  });

  it('is unchanged on points outside the affected turns', () => {
    const sim = simulate(turn());
    expect(hover(0, sim)).toBe(hover(0));
    expect(hover(3, sim)).toBe(hover(3));
  });

  it('hides the cache-read row only when both values are 0', () => {
    const data = transformTimeline([point('10:37:00.000', 0)], THRESHOLDS.maxTokens);
    const both = simulateCacheRead(data, [turn({ marker: 'expired_both' })], THRESHOLDS.maxTokens);
    const kept = simulateCacheRead(data, [turn({ marker: 'kept', simulated_cache_read: 89_100 })], THRESHOLDS.maxTokens);
    expect(hover(0, both, data)).not.toContain('Cache read');
    expect(hover(0, kept, data)).toContain('Cache read: 89.1K <s class="tt-actual">0</s>');
  });
});

describe('simulationPlugin', () => {
  /** Runs both hooks on a plot where 1 px = 1 s and 1 %, and records what is drawn. */
  function draw(simulation: ChartSimulation, from: string, to: string) {
    vi.stubGlobal('devicePixelRatio', 1);
    const bands: { x: number; width: number }[] = [];
    const labels: string[] = [];
    const dots: { x: number; y: number; fill: string; stroke: string }[] = [];
    const ctx = {
      fillStyle: '',
      strokeStyle: '',
      save() {},
      restore() {},
      beginPath() {},
      fill() {},
      measureText: (label: string) => ({ width: label.length * 6 }),
      fillRect: (x: number, _y: number, width: number) => bands.push({ x, width }),
      fillText: (label: string) => labels.push(label),
      arc(x: number, y: number) { dots.push({ x, y, fill: '', stroke: '' }); },
      stroke() { Object.assign(dots.at(-1)!, { fill: ctx.fillStyle, stroke: ctx.strokeStyle }); },
    };
    const min = sec(from);
    const u = {
      ctx,
      bbox: { left: 0, top: 0, width: sec(to) - min, height: 100 },
      scales: { x: { min, max: sec(to) }, y: { min: 0, max: 100 } },
      valToPos: (v: number, axis: string) => (axis === 'x' ? v - min : 100 - v),
    } as unknown as uPlot;
    const { drawClear, draw: onTop } = simulationPlugin(simulation).hooks as Record<string, ((u: uPlot) => void)[]>;
    drawClear[0](u);
    expect(dots).toEqual([]); // dots are drawn after the lines
    onTop[0](u);
    return { bands, labels, dots };
  }

  it('draws a labelled band and a dot in the colours of each marker type', () => {
    const sim = simulate(
      turn(),
      turn({ marker: 'kept', simulated_cache_read: 100_000 }),
      turn({ marker: 'expired_both', gap_ms: 84 * 60_000 }),
    );
    const { bands, labels, dots } = draw(sim, '10:00:00.000', '10:40:00.000');

    expect(bands[0]).toEqual({ x: 0, width: 37 * 60 });
    expect(labels).toEqual(['37m', '37m', '1h 24m']);
    expect(dots).toEqual([
      { x: 37 * 60, y: 100, fill: CHART.amberExpired, stroke: CHART.white },
      { x: 37 * 60, y: 50, fill: CHART.teal, stroke: CHART.white },
      { x: 37 * 60, y: 100, fill: CHART.white, stroke: CHART.textSecondary },
    ]);
  });

  it('clamps a band to the zoomed range and hides the dot outside it', () => {
    const { bands, labels, dots } = draw(simulate(turn()), '10:10:00.000', '10:20:00.000');
    expect(bands).toEqual([{ x: 0, width: 600 }]);
    expect(labels).toEqual(['37m']);
    expect(dots).toEqual([]);
  });

  it('draws nothing for a pause outside the zoomed range', () => {
    const { bands, dots } = draw(simulate(turn()), '10:37:05.000', '10:40:00.000');
    expect(bands).toEqual([]);
    expect(dots).toEqual([]);
  });

  it('clears the dash of the actual series, so marker outlines are solid', () => {
    const setLineDash = vi.fn();
    const { drawSeries } = simulationPlugin(simulate(turn())).hooks as unknown as Record<string, ((u: uPlot) => void)[]>;
    drawSeries[0]({ ctx: { setLineDash } } as unknown as uPlot);
    expect(setLineDash).toHaveBeenCalledWith([]);
  });

  it('leaves out the label of a band that is too narrow', () => {
    const { bands, labels } = draw(simulate(turn()), '10:36:50.000', '10:40:00.000');
    expect(bands).toEqual([{ x: 0, width: 10 }]);
    expect(labels).toEqual([]);
  });
});
