import type { CacheTtlMarker, CacheTtlTurn, TokenDataPoint, ContextThresholds, EventAnnotation } from "../../../src/shared/types";
import { MODEL_THRESHOLDS, SONNET_1M_THRESHOLDS } from "../../../src/shared/model-thresholds";
import { contextWindowFor } from "../../../src/shared/cost";
import type uPlot from "uplot";
import { CHART } from './chart-palette';

// ── Model threshold resolution ─────────────────────────────────────

/** Alias kept for backward-compat within chart code. */
export type ChartThresholds = ContextThresholds;

export function resolveThresholds(model: string | null | undefined): ChartThresholds {
  let base = MODEL_THRESHOLDS.sonnet;
  if (model) {
    const lower = model.toLowerCase();
    // Sonnets with a 1M context window (the [1m] marker or a default-1M model
    // like sonnet-5) follow the 1M compaction profile.
    if (lower.includes('sonnet') && (contextWindowFor(model) ?? 0) >= 1_000_000) {
      base = SONNET_1M_THRESHOLDS;
    } else {
      for (const key of Object.keys(MODEL_THRESHOLDS)) {
        if (lower.includes(key)) { base = MODEL_THRESHOLDS[key]; break; }
      }
    }
  }
  // Source the context window from models.json; keep the family's pct thresholds.
  return { ...base, maxTokens: contextWindowFor(model) ?? base.maxTokens };
}

// ── Data transformation ────────────────────────────────────────────

/** An annotation resolved to the nearest timeline index (frontend-computed from its timestamp). */
export type ResolvedAnnotation = EventAnnotation & { index: number };

export interface ChartData {
  timestamps: number[];        // epoch seconds
  effectiveContext: number[];   // raw tokens for tooltip display
  cacheReadTokens: number[];   // raw cache read tokens for tooltip
  contextPct: number[];        // Y-axis series: context utilization %
  cacheReadPct: number[];      // Y-axis series: cache read as % of max
  compactionIndices: number[]; // indices into timestamps where compaction occurred
  points: TokenDataPoint[];    // original data for tooltips
  annotations: ResolvedAnnotation[];
}

function pctOf(tokens: number, maxTokens: number): number {
  return maxTokens > 0 ? (tokens / maxTokens) * 100 : 0;
}

export function transformTimeline(timeline: TokenDataPoint[], maxTokens: number, annotations?: EventAnnotation[]): ChartData {
  const timestamps: number[] = [];
  const effectiveContext: number[] = [];
  const cacheReadTokens: number[] = [];
  const contextPct: number[] = [];
  const cacheReadPct: number[] = [];
  const compactionIndices: number[] = [];

  for (let i = 0; i < timeline.length; i++) {
    const p = timeline[i];
    timestamps.push(new Date(p.timestamp).getTime() / 1000);
    effectiveContext.push(p.input_tokens + p.cache_read_tokens + (p.cache_write_tokens ?? 0));
    cacheReadTokens.push(p.cache_read_tokens);
    contextPct.push(p.context_pct);
    cacheReadPct.push(pctOf(p.cache_read_tokens, maxTokens));
    if (p.is_compaction) compactionIndices.push(i);
  }

  // Resolve each annotation's timestamp to the nearest timeline index.
  const resolvedAnnotations: ResolvedAnnotation[] = (annotations ?? []).map((ann) => {
    let index = -1;
    if (timestamps.length > 0) {
      const annSec = new Date(ann.timestamp).getTime() / 1000;
      let bestDiff = Infinity;
      for (let i = 0; i < timestamps.length; i++) {
        const diff = Math.abs(timestamps[i] - annSec);
        if (diff < bestDiff) {
          bestDiff = diff;
          index = i;
        }
      }
    }
    return { ...ann, index };
  });

  return {
    timestamps, effectiveContext, cacheReadTokens, contextPct, cacheReadPct,
    compactionIndices, points: timeline, annotations: resolvedAnnotations,
  };
}

// ── Cache TTL simulation ───────────────────────────────────────────

/** Where to draw an affected turn's dot and the pause before it. */
export interface SimulationMarker {
  kind: CacheTtlMarker;
  pauseStart: number;          // epoch seconds
  time: number;                // epoch seconds; also the end of the pause band
  pct: number;                 // simulated cache read as % of max
  gapMs: number;
}

export interface ChartSimulation {
  cacheReadTokens: number[];   // per chart point, like ChartData.cacheReadTokens
  cacheReadPct: number[];
  markers: SimulationMarker[];
  turnByIndex: Map<number, CacheTtlTurn>; // chart point index → its affected turn
}

/** Label and canvas colours of each marker type, shared by the dots, tooltip and legend. */
export const SIMULATION_MARKERS: Record<CacheTtlMarker, { label: string; fill: string; stroke: string }> = {
  expired: { label: "5m cache expired", fill: CHART.amberExpired, stroke: CHART.white },
  kept: { label: "Kept by 1h", fill: CHART.teal, stroke: CHART.white },
  expired_both: { label: "Expired on both", fill: CHART.white, stroke: CHART.textSecondary },
};

/**
 * Applies the turns affected by the other cache TTL to the chart. A point
 * belongs to a turn when it lies between the turn's first and last transcript
 * line; every other point keeps its actual cache read.
 */
export function simulateCacheRead(
  chartData: ChartData,
  turns: CacheTtlTurn[],
  maxTokens: number,
): ChartSimulation {
  const cacheReadTokens = [...chartData.cacheReadTokens];
  const cacheReadPct = [...chartData.cacheReadPct];
  const turnByIndex = new Map<number, CacheTtlTurn>();

  const markers = turns.map((turn): SimulationMarker => {
    const start = Date.parse(turn.started_at) / 1000;
    const end = Date.parse(turn.ended_at) / 1000;
    const pct = pctOf(turn.simulated_cache_read, maxTokens);
    let time: number | null = null;

    chartData.timestamps.forEach((ts, i) => {
      if (ts < start || ts > end) return;
      time ??= ts;
      cacheReadTokens[i] = turn.simulated_cache_read;
      cacheReadPct[i] = pct;
      turnByIndex.set(i, turn);
    });

    return {
      kind: turn.marker,
      pauseStart: Date.parse(turn.prev_started_at) / 1000,
      time: time ?? start, // a thinking-only turn has no chart point
      pct,
      gapMs: turn.gap_ms,
    };
  });

  return { cacheReadTokens, cacheReadPct, markers, turnByIndex };
}

/** Length of a pause: "11m", "1h 24m". */
export function formatPause(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

// ── uPlot plugins ──────────────────────────────────────────────────

/** Draws horizontal threshold zone bands with dashed lines and % labels */
export function thresholdPlugin(thresholds: ChartThresholds): uPlot.Plugin {
  return {
    hooks: {
      draw: [
        (u: uPlot) => {
          const ctx = u.ctx;
          const { left, top, width, height } = u.bbox;

          const yScale = u.scales.y;
          if (yScale.min == null || yScale.max == null) return;

          const valToY = (val: number) => u.valToPos(val, "y", true);

          ctx.save();

          const warningPct = thresholds.warningPct;
          const dangerPct = thresholds.dangerPct;

          // Warning zone: warningPct → dangerPct
          if (warningPct <= yScale.max && warningPct >= yScale.min) {
            const warningY = valToY(warningPct);
            const dangerY = dangerPct <= yScale.max ? valToY(dangerPct) : valToY(yScale.max);

            ctx.fillStyle = CHART.amberZoneFill;
            ctx.fillRect(left, dangerY, width, warningY - dangerY);

            // Dashed line at warning threshold
            ctx.setLineDash([4, 4]);
            ctx.lineWidth = 1;
            ctx.strokeStyle = CHART.amberZoneStroke;
            ctx.beginPath();
            ctx.moveTo(left, warningY);
            ctx.lineTo(left + width, warningY);
            ctx.stroke();
            ctx.setLineDash([]);

            // Simple % label
            ctx.font = "500 10px IBM Plex Mono, monospace";
            ctx.textAlign = "end";
            ctx.fillStyle = CHART.amberZoneLabel;
            ctx.fillText(`${warningPct}%`, left + width - 4, warningY - 4);
          }

          // Danger zone: dangerPct → top of chart
          if (dangerPct <= yScale.max && dangerPct >= yScale.min) {
            const dangerY = valToY(dangerPct);

            ctx.fillStyle = CHART.redZoneFill;
            ctx.fillRect(left, top, width, dangerY - top);

            // Dashed line at danger threshold
            ctx.setLineDash([4, 4]);
            ctx.lineWidth = 1;
            ctx.strokeStyle = CHART.redZoneStroke;
            ctx.beginPath();
            ctx.moveTo(left, dangerY);
            ctx.lineTo(left + width, dangerY);
            ctx.stroke();
            ctx.setLineDash([]);

            // Simple % label
            ctx.font = "500 10px IBM Plex Mono, monospace";
            ctx.textAlign = "end";
            ctx.fillStyle = CHART.redZoneLabel;
            ctx.fillText(`${dangerPct}%`, left + width - 4, dangerY - 4);
          }

          ctx.restore();
        },
      ],
    },
  };
}

/** Draws vertical compaction markers with C1, C2, C3 pill labels */
export function compactionPlugin(chartData: ChartData): uPlot.Plugin {
  return {
    hooks: {
      draw: [
        (u: uPlot) => {
          const ctx = u.ctx;
          const { top, height } = u.bbox;

          ctx.save();

          for (let i = 0; i < chartData.compactionIndices.length; i++) {
            const idx = chartData.compactionIndices[i];
            const ts = chartData.timestamps[idx];
            const x = u.valToPos(ts, "x", true);

            // Vertical dashed line
            ctx.setLineDash([6, 3]);
            ctx.lineWidth = 1.5;
            ctx.strokeStyle = CHART.redCompaction;
            ctx.beginPath();
            ctx.moveTo(x, top);
            ctx.lineTo(x, top + height + 8);
            ctx.stroke();

            // Pill label at top
            const label = `C${i + 1}`;
            ctx.setLineDash([]);
            ctx.font = "bold 9px IBM Plex Mono, monospace";
            const tw = ctx.measureText(label).width;
            const pillW = tw + 10;
            const pillH = 16;
            const lx = x - pillW / 2;
            const ly = top - 3;

            ctx.fillStyle = CHART.ctxDanger;
            ctx.beginPath();
            ctx.roundRect(lx, ly, pillW, pillH, 4);
            ctx.fill();
            ctx.fillStyle = CHART.white;
            ctx.fillText(label, lx + 5, ly + 11.5);
          }

          ctx.restore();
        },
      ],
    },
  };
}

/** Draws event markers (file reads, agent events, compaction diamonds) on data points */
export function eventMarkerPlugin(chartData: ChartData): uPlot.Plugin {
  return {
    hooks: {
      draw: [
        (u: uPlot) => {
          const ctx = u.ctx;
          ctx.save();

          const dpr = devicePixelRatio;

          // Draw compaction diamonds first (from compactionIndices)
          for (const idx of chartData.compactionIndices) {
            const ts = chartData.timestamps[idx];
            const pct = chartData.contextPct[idx];
            const cx = u.valToPos(ts, "x", true);
            const cy = u.valToPos(pct, "y", true);
            const r = 6;

            ctx.beginPath();
            ctx.moveTo(cx, cy - r);
            ctx.lineTo(cx + r - 1, cy);
            ctx.moveTo(cx, cy - r);
            ctx.lineTo(cx - r + 1, cy);
            ctx.moveTo(cx, cy + r);
            ctx.lineTo(cx + r - 1, cy);
            ctx.moveTo(cx, cy + r);
            ctx.lineTo(cx - r + 1, cy);
            ctx.closePath();

            // Diamond shape
            ctx.beginPath();
            ctx.moveTo(cx, cy - r);
            ctx.lineTo(cx + r - 1, cy);
            ctx.lineTo(cx, cy + r);
            ctx.lineTo(cx - r + 1, cy);
            ctx.closePath();
            ctx.fillStyle = CHART.ctxDanger;
            ctx.fill();
            ctx.strokeStyle = CHART.white;
            ctx.lineWidth = 1.5;
            ctx.stroke();
          }

          // Draw annotation markers (skip if too many to avoid clutter)
          const annotations = chartData.annotations;
          const showMinor = annotations.length <= 30;

          for (const ann of annotations) {
            if (ann.index < 0 || ann.index >= chartData.timestamps.length) continue;

            // Skip bash/other_tool markers when there are many
            if (!showMinor && (ann.marker_type === 'bash' || ann.marker_type === 'other_tool')) continue;

            const ts = chartData.timestamps[ann.index];
            const pct = chartData.contextPct[ann.index];
            const cx = u.valToPos(ts, "x", true);
            const cy = u.valToPos(pct, "y", true);

            let fillColor: string;
            const r = 4;
            switch (ann.marker_type) {
              case 'file_read':
              case 'file_write':
                fillColor = CHART.purple;
                break;
              case 'agent':
                fillColor = CHART.teal;
                break;
              case 'bash':
                fillColor = CHART.grayMid;
                break;
              default:
                fillColor = CHART.grayLight;
                break;
            }

            ctx.beginPath();
            ctx.arc(cx, cy, r, 0, Math.PI * 2);
            ctx.fillStyle = fillColor;
            ctx.fill();
            ctx.strokeStyle = CHART.white;
            ctx.lineWidth = 1.5;
            ctx.stroke();
          }

          ctx.restore();
        },
      ],
    },
  };
}

/** Draws pause bands behind the lines, and a dot on each affected turn above them */
export function simulationPlugin(simulation: ChartSimulation): uPlot.Plugin {
  return {
    hooks: {
      drawClear: [
        (u: uPlot) => {
          const { min, max } = u.scales.x;
          if (min == null || max == null) return;

          const ctx = u.ctx;
          const { top, height } = u.bbox;
          const dpr = devicePixelRatio;

          ctx.save();
          ctx.font = `${10 * dpr}px IBM Plex Mono, monospace`;
          ctx.textAlign = "center";
          ctx.textBaseline = "alphabetic";

          for (const marker of simulation.markers) {
            const from = Math.max(marker.pauseStart, min);
            const to = Math.min(marker.time, max);
            if (to <= from) continue;

            const x = u.valToPos(from, "x", true);
            const width = u.valToPos(to, "x", true) - x;
            ctx.fillStyle = CHART.pauseBandFill;
            ctx.fillRect(x, top, width, height);

            const label = formatPause(marker.gapMs);
            if (ctx.measureText(label).width + 6 * dpr <= width) {
              ctx.fillStyle = CHART.textSecondary;
              ctx.fillText(label, x + width / 2, top + 11 * dpr);
            }
          }

          ctx.restore();
        },
      ],
      drawSeries: [
        // uPlot leaves the actual series' dash set, which would dash every marker outline
        (u: uPlot) => u.ctx.setLineDash([]),
      ],
      draw: [
        (u: uPlot) => {
          const { x: xScale, y: yScale } = u.scales;
          if (xScale.min == null || xScale.max == null || yScale.max == null) return;

          const ctx = u.ctx;
          const dpr = devicePixelRatio;

          ctx.save();
          ctx.lineWidth = 1.5 * dpr;

          for (const { kind, time, pct } of simulation.markers) {
            if (time < xScale.min || time > xScale.max || pct > yScale.max) continue;

            ctx.beginPath();
            ctx.arc(u.valToPos(time, "x", true), u.valToPos(pct, "y", true), 4.5 * dpr, 0, Math.PI * 2);
            ctx.fillStyle = SIMULATION_MARKERS[kind].fill;
            ctx.fill();
            ctx.strokeStyle = SIMULATION_MARKERS[kind].stroke;
            ctx.stroke();
          }

          ctx.restore();
        },
      ],
    },
  };
}

// ── Tooltip plugin ─────────────────────────────────────────────────

function formatTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
  if (n >= 1000) return (n / 1000).toFixed(1) + "K";
  return String(n);
}

/** Signed $ change. A non-zero amount never reads as "$0.00". */
function formatCostDelta(delta: number): string {
  if (delta === 0) return "$0.00";
  const size = Math.abs(delta);
  if (size < 0.01) return "&lt;$0.01";
  return `${delta < 0 ? "\u2212" : "+"}$${size.toFixed(2)}`;
}

function tooltipRow(color: string, text: string): string {
  return `<div class="tt-row"><span class="tt-dot" style="background:${color}"></span>${text}</div>`;
}

/** Tooltip lines for a point of an affected turn: pause length, tokens moved, $ change. */
export function simulationTooltipHtml(turn: CacheTtlTurn): string {
  const { label, fill } = SIMULATION_MARKERS[turn.marker];
  const tokens = formatTokens(turn.tokens_moved);

  let content = `<div class="tt-event-sep"></div>`;
  content += `<div class="tt-sim-title">${label} \u00b7 ~${formatPause(turn.gap_ms)} idle</div>`;
  if (turn.marker === "expired") {
    content += tooltipRow(fill, `${tokens} re-written at 5m rate`);
  } else if (turn.marker === "kept") {
    content += tooltipRow(fill, `${tokens} read instead of re-written`);
  }
  if (turn.cost_delta !== null) {
    content += `<div class="tt-sim-cost">${formatCostDelta(turn.cost_delta)} est. on this turn</div>`;
  }
  return content;
}

export function tooltipPlugin(
  chartData: ChartData,
  thresholds: ChartThresholds,
  simulation?: ChartSimulation,
): uPlot.Plugin {
  let tooltip: HTMLDivElement | null = null;

  function show(left: number, top: number, html: string) {
    if (!tooltip) return;
    tooltip.innerHTML = html;
    tooltip.style.display = "block";
    tooltip.style.left = left + "px";
    tooltip.style.top = top + "px";
  }

  function hide() {
    if (tooltip) tooltip.style.display = "none";
  }

  // Build a lookup: index → annotations
  const annotationsByIndex = new Map<number, ResolvedAnnotation[]>();
  for (const ann of chartData.annotations) {
    let list = annotationsByIndex.get(ann.index);
    if (!list) {
      list = [];
      annotationsByIndex.set(ann.index, list);
    }
    list.push(ann);
  }

  return {
    hooks: {
      init: [
        (u: uPlot) => {
          tooltip = document.createElement("div");
          tooltip.className = "chart-tooltip";
          tooltip.style.display = "none";
          u.over.appendChild(tooltip);
        },
      ],
      setCursor: [
        (u: uPlot) => {
          const idx = u.cursor.idx;
          if (idx == null || idx < 0 || idx >= chartData.points.length) {
            hide();
            return;
          }

          const pt = chartData.points[idx];
          const cx = u.cursor.left!;
          const cy = u.cursor.top!;

          // Zone color for %
          let pctColor = CHART.ctxSafe;
          if (pt.context_pct >= thresholds.dangerPct) pctColor = CHART.ctxDanger;
          else if (pt.context_pct >= thresholds.warningPct) pctColor = CHART.ctxWarn;

          const effectiveCtx = pt.input_tokens + pt.cache_read_tokens + (pt.cache_write_tokens ?? 0);

          let content = `<div class="tt-time">${new Date(pt.timestamp).toLocaleTimeString()}</div>`;
          content += `<div class="tt-pct" style="color:${pctColor}">${pt.context_pct.toFixed(1)}%</div>`;
          content += `<div class="tt-row"><span class="tt-dot" style="background:${CHART.purple}"></span>${formatTokens(effectiveCtx)} of ${formatTokens(thresholds.maxTokens)} tokens</div>`;
          const cacheRead = simulation ? simulation.cacheReadTokens[idx] : pt.cache_read_tokens;
          if (cacheRead > 0 || pt.cache_read_tokens > 0) {
            const actual = cacheRead !== pt.cache_read_tokens
              ? ` <s class="tt-actual">${formatTokens(pt.cache_read_tokens)}</s>`
              : "";
            content += tooltipRow(CHART.teal, `Cache read: ${formatTokens(cacheRead)}${actual}`);
          }

          if (pt.is_compaction) {
            content += `<div class="tt-compaction">Compaction</div>`;
          }

          const affectedTurn = simulation?.turnByIndex.get(idx);
          if (affectedTurn) content += simulationTooltipHtml(affectedTurn);

          // Event annotations — show single largest, collapse rest
          const anns = annotationsByIndex.get(idx);
          if (anns && anns.length > 0) {
            const typeColors: Record<string, string> = {
              file_read: CHART.purple, file_write: CHART.purple,
              agent: CHART.teal, bash: CHART.grayMid, other_tool: CHART.grayLight,
            };
            const typeLabels: Record<string, string> = {
              file_read: "Read", file_write: "Write",
              agent: "Agent", bash: "Bash", other_tool: "Tool",
            };

            // Sort by token_delta descending (largest impact first)
            const sorted = [...anns].sort((a, b) => {
              return (b.token_delta ?? 0) - (a.token_delta ?? 0);
            });

            const primary = sorted[0];
            // Truncate label from the left, keeping filename visible
            let label = primary.label;
            if (label.length > 32) label = "…" + label.slice(-29);

            content += `<div class="tt-event-sep"></div>`;
            content += `<div class="tt-event">`;
            content += `<div class="tt-event-label" style="color:${typeColors[primary.marker_type] ?? CHART.purple}">${typeLabels[primary.marker_type] ?? primary.tool_name}: ${escapeHtml(label)}</div>`;
            if (primary.token_delta) {
              content += `<div class="tt-event-tokens">${primary.token_delta > 0 ? '+' : ''}${formatTokens(Math.abs(primary.token_delta))} tokens</div>`;
            }
            content += `</div>`;

            if (sorted.length > 1) {
              const rest = sorted.slice(1);
              const byType: Record<string, number> = {};
              for (const ev of rest) {
                const lbl = typeLabels[ev.marker_type] ?? ev.tool_name;
                byType[lbl] = (byType[lbl] || 0) + 1;
              }
              const summary = Object.entries(byType).map(([t, c]) => `${c} ${t}`).join(", ");
              content += `<div class="tt-event-more">+ ${rest.length} more (${summary})</div>`;
            }
          }

          // Position tooltip to the right of cursor, flip if near edge
          const overWidth = u.over.getBoundingClientRect().width;
          const tooltipLeft = cx + 16 > overWidth - 200 ? cx - 216 : cx + 16;
          show(tooltipLeft, cy - 20, content);

          // Simulation lines make the tooltip bigger, so place it by its real size:
          // the card clips anything below the chart, where the expired dots are.
          if (simulation && tooltip) {
            const { offsetWidth, offsetHeight } = tooltip;
            const fitsRight = cx + 16 + offsetWidth <= overWidth;
            tooltip.style.left = (fitsRight ? cx + 16 : Math.max(0, cx - 16 - offsetWidth)) + "px";
            tooltip.style.top = Math.min(cy - 20, u.over.clientHeight - offsetHeight) + "px";
          }
        },
      ],
      setSelect: [hide],
    },
  };
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// ── Auto-scaling Y-axis ─────────────────────────────────────────────

export interface YScale {
  maxY: number;
  tickStep: number;
  warningVisible: boolean;
  dangerVisible: boolean;
}

export function computeYScale(contextPct: number[], thresholds: ChartThresholds): YScale {
  const peakPct = contextPct.length > 0 ? Math.max(...contextPct) : 0;
  const niceSteps = [5, 10, 15, 20, 25, 30, 40, 50, 60, 80, 100];
  const target = peakPct * 1.3;
  let maxY = 100;
  for (const step of niceSteps) {
    const candidate = Math.ceil(target / step) * step;
    if (candidate >= target && candidate >= peakPct + 2) {
      maxY = candidate;
      break;
    }
  }
  maxY = Math.min(maxY, 100);
  // Ensure at least 5
  if (maxY < 5) maxY = 5;

  let tickStep: number;
  if (maxY <= 10) tickStep = 2;
  else if (maxY <= 20) tickStep = 5;
  else if (maxY <= 50) tickStep = 10;
  else tickStep = 20;

  return {
    maxY,
    tickStep,
    warningVisible: thresholds.warningPct <= maxY,
    dangerVisible: thresholds.dangerPct <= maxY,
  };
}

// ── Crosshair plugin ────────────────────────────────────────────────

/** Draws a vertical crosshair line at cursor position */
export function crosshairPlugin(): uPlot.Plugin {
  let crosshairEl: HTMLDivElement | null = null;

  return {
    hooks: {
      init: [
        (u: uPlot) => {
          crosshairEl = document.createElement("div");
          crosshairEl.className = "chart-crosshair";
          crosshairEl.style.display = "none";
          u.over.appendChild(crosshairEl);
        },
      ],
      setCursor: [
        (u: uPlot) => {
          if (!crosshairEl) return;
          const left = u.cursor.left!;
          if (left < 0 || u.cursor.idx == null) {
            crosshairEl.style.display = "none";
            return;
          }
          crosshairEl.style.display = "block";
          crosshairEl.style.left = left + "px";
          crosshairEl.style.height = u.over.clientHeight + "px";
        },
      ],
    },
  };
}

// ── Build uPlot options ────────────────────────────────────────────

/** Gradient fill function for the context % series */
function contextGradientFill(u: uPlot, _seriesIdx: number): string | CanvasGradient {
  const { top, height } = u.bbox;
  if (!height || !isFinite(top) || !isFinite(height)) {
    return CHART.purpleGradFill0;
  }
  const grad = u.ctx.createLinearGradient(0, top, 0, top + height);
  grad.addColorStop(0, CHART.purpleGradStop0);
  grad.addColorStop(1, CHART.purpleGradStop1);
  return grad;
}

/** Chart data matching the series of buildChartOpts; pass both the same simulation. */
export function buildChartData(chartData: ChartData, simulation?: ChartSimulation): uPlot.AlignedData {
  const { timestamps, contextPct, cacheReadPct } = chartData;
  return simulation
    ? [timestamps, contextPct, simulation.cacheReadPct, cacheReadPct]
    : [timestamps, contextPct, cacheReadPct];
}

export function buildChartOpts(
  chartData: ChartData,
  thresholds: ChartThresholds,
  width: number,
  height: number,
  simulation?: ChartSimulation,
): uPlot.Options {
  const yScale = computeYScale(chartData.contextPct, thresholds);

  return {
    width,
    height,
    cursor: {
      drag: { x: true, y: false, setScale: true },
      points: {
        size: (_u: uPlot, _seriesIdx: number) => 5 * devicePixelRatio,
        width: 0,
        stroke: "transparent",
        fill: (_u: uPlot, seriesIdx: number) => {
          // No cache-read hover points in a simulation: they would cover the marker dots
          if (simulation && seriesIdx > 1) return "transparent";
          const fills = ["", CHART.purple, CHART.tealCursorFill];
          return fills[seriesIdx] || CHART.grayMid;
        },
      },
    },
    scales: {
      x: { time: true },
      y: {
        auto: false,
        range: [0, yScale.maxY] as uPlot.Range.MinMax,
      },
    },
    axes: [
      {
        stroke: CHART.grayLight,
        grid: { show: false },
        ticks: { show: false },
        font: "10px IBM Plex Mono, monospace",
        gap: 8,
        values: (_u: uPlot, vals: number[]) =>
          vals.map((v) => {
            const d = new Date(v * 1000);
            return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
          }),
      },
      {
        stroke: CHART.grayLight,
        grid: { stroke: CHART.gridStroke, width: 1 },
        ticks: { show: false },
        font: "10px IBM Plex Mono, monospace",
        size: 36,
        gap: 8,
        incrs: [1, 2, 5, 10, 20, 25, 50, 100].filter(v => v >= yScale.tickStep),
        values: (_u: uPlot, vals: number[]) =>
          vals.map((v) => v + "%"),
      },
    ],
    series: [
      {}, // x-axis (timestamps)
      {
        label: "Context %",
        stroke: CHART.purple,
        width: 2,
        fill: contextGradientFill as any,
        points: { show: false },
      },
      {
        label: "Cache Read",
        stroke: simulation ? CHART.teal : CHART.tealSeriesStroke,
        width: simulation ? 1.5 : 1,
        fill: simulation ? CHART.tealSimulatedFill : CHART.tealSeriesFill,
        points: { show: false },
      },
      ...(simulation ? [{
        label: "Actual cache read",
        stroke: CHART.actualSeriesStroke,
        width: 1,
        dash: [3, 3],
        points: { show: false },
      }] : []),
    ],
    plugins: [
      thresholdPlugin(thresholds),
      compactionPlugin(chartData),
      eventMarkerPlugin(chartData),
      ...(simulation ? [simulationPlugin(simulation)] : []),
      crosshairPlugin(),
      tooltipPlugin(chartData, thresholds, simulation),
    ],
  };
}
