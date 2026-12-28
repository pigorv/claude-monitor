import { html } from "htm/preact";
import type {
  CacheTtl,
  CacheTtlComparison,
  CacheTtlUnavailableReason,
  CacheTtlVerdict,
} from "../../../src/shared/types";

const TTLS: CacheTtl[] = ["5m", "1h"];

const HELP =
  "Replays this session's main conversation on the other cache TTL. Pauses are measured from transcript times, so results are estimates. The verdict is about this session only.";

function otherTtl(ttl: CacheTtl): CacheTtl {
  return ttl === "5m" ? "1h" : "5m";
}

/** Radio-group arrow keys. With two options, moving either way picks the other one. */
export function ttlForKey(current: CacheTtl, key: string): CacheTtl | null {
  return ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(key)
    ? otherTtl(current)
    : null;
}

/** Amount without its sign. A non-zero amount never reads as "$0.00". */
function formatUsd(cost: number): string {
  const size = Math.abs(cost);
  return size > 0 && size < 0.01 ? "<$0.01" : "$" + size.toFixed(2);
}

function formatPct(pct: number): string {
  const rounded = Math.round(pct);
  return pct > 0 && rounded === 0 ? "<1%" : `${rounded}%`;
}

/** Puts a prefix such as "~" or "+" on an amount, unless it is zero or already a "<" bound. */
function prefixed(prefix: string, amount: string): string {
  return amount.startsWith("<") || amount === "$0.00" || amount === "0%" ? amount : prefix + amount;
}

const ICON_PATHS: Record<CacheTtlVerdict | "info", unknown> = {
  switch: html`<path d="M2 4.2h7M7 2l2.2 2.2L7 6.4M10 7.8H3M5 5.6L2.8 7.8 5 10" />`,
  keep: html`<path d="M2.5 6.3l2.4 2.4 4.6-5" />`,
  no_difference: html`<path d="M2.5 4.5h7M2.5 7.5h7" />`,
  info: html`<circle cx="6" cy="6" r="4.3" /><path d="M6 5.6v2.6M6 3.7v.1" />`,
};

function icon(name: CacheTtlVerdict | "info") {
  return html`<svg class="ttl-icon" width="13" height="13" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name]}</svg>`;
}

function infoNote(title: string, text: unknown) {
  return html`<span class="ttl-note">${icon("info")}<span><b>${title}:</b> <span>${text}</span></span></span>`;
}

function expiredNote() {
  return html`<span class="ttl-note" id="ttl-expired-note">Transcript expired, so the comparison isn't available for this session</span>`;
}

function unavailableNote(reason: CacheTtlUnavailableReason | undefined) {
  switch (reason) {
    case "ttl_unknown":
      return infoNote("Can't compare TTLs", "this transcript doesn't record which TTL was used");
    case "no_cache_writes":
      return infoNote("Nothing to compare", "this session didn't write to the cache");
    case "totals_mismatch":
      return infoNote(
        "Can't compare yet",
        html`the transcript has changed since it was imported. If this session is still running, try again in about 15 seconds. Otherwise re-import from <a href="#/settings">Settings</a>`,
      );
    default:
      return null;
  }
}

function verdictNote(result: CacheTtlComparison) {
  const { actual_ttl, verdict, diff, diff_pct } = result;
  if (!actual_ttl) return null;
  if (verdict === null || diff === null || diff_pct === null) {
    return infoNote("No price for this model", "the chart can be simulated, but not the cost");
  }

  const other = otherTtl(actual_ttl);
  const amount = prefixed("~", formatUsd(diff));
  const pct = formatPct(diff_pct);
  const copy = {
    switch: {
      title: `Consider ${other}`,
      text: "would save",
      amount: `${amount} (${pct})`,
    },
    keep: {
      title: `Keep ${actual_ttl}`,
      text: `${other} would cost`,
      amount: `${amount} more (${prefixed("+", pct)})`,
    },
    no_difference: {
      title: "No real difference",
      text: `${other} would cost`,
      amount: diff === 0 ? "the same" : `${amount} ${diff < 0 ? "less" : "more"} (${pct})`,
    },
  }[verdict];

  return html`<span class=${`ttl-note ${verdict}`}>${icon(verdict)}<span><b>${copy.title}:</b> <span>${copy.text}</span> <span class="ttl-note-amount">${copy.amount}</span></span></span>`;
}

function ttlSwitch(
  result: CacheTtlComparison,
  shown: CacheTtl | null,
  onSelect: (ttl: CacheTtl) => void,
) {
  const disabled = result.status !== "ok";

  function handleKeyDown(e: KeyboardEvent) {
    // Alt+arrow and the like belong to the browser.
    if (!shown || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const next = ttlForKey(shown, e.key);
    if (!next) return;
    e.preventDefault();
    onSelect(next);
    (e.currentTarget as HTMLElement).querySelector<HTMLElement>(`[data-ttl="${next}"]`)?.focus();
  }

  return html`
    <div class="ttl-seg" role="radiogroup" aria-label="Cache TTL" aria-describedby="ttl-help" onKeyDown=${handleKeyDown}>
      ${TTLS.map(
        (ttl) => html`
          <button
            key=${ttl}
            type="button"
            role="radio"
            class=${`ttl-seg-btn${ttl === shown ? " selected" : ""}`}
            data-ttl=${ttl}
            aria-checked=${ttl === shown ? "true" : "false"}
            tabindex=${ttl === shown ? 0 : -1}
            disabled=${disabled}
            onClick=${() => onSelect(ttl)}
          >
            ${ttl}${ttl === result.actual_ttl && html` <span class="ttl-seg-tag">${result.mixed ? "mostly" : "actual"}</span>`}
          </button>
        `,
      )}
    </div>
  `;
}

/**
 * Counts only the pauses the TTLs disagree on. "Additional", because the chart
 * also marks the pauses that outlived both.
 */
function pauseSummary(result: CacheTtlComparison, simulated: CacheTtl): string {
  const marker = simulated === "5m" ? "expired" : "kept";
  const n = result.turns.filter((t) => t.marker === marker).length;
  const count = n === 0 ? "No" : String(n);
  return simulated === "5m"
    ? `${count} additional ${n === 1 ? "pause" : "pauses"} would have outlived the cache`
    : `${count} ${n === 1 ? "expiry" : "expiries"} avoided`;
}

function figure(label: string, value: string, isActual = false) {
  return html`
    <span>
      <span class="ttl-figure-label">${label}</span>
      <span class=${`ttl-figure-value${isActual ? " actual" : ""}`}>${value}</span>
    </span>
  `;
}

function estimateRow(result: CacheTtlComparison, actual: CacheTtl) {
  const simulated = otherTtl(actual);
  const { simulated_cost, actual_cost, agents_cost, diff, diff_pct } = result;
  const sign = diff !== null && diff < 0 ? "−" : "+";

  return html`
    <div class="ttl-estimate">
      <span class="ttl-estimate-tag">Estimate</span>
      ${simulated_cost !== null &&
      actual_cost !== null &&
      diff !== null &&
      diff_pct !== null &&
      html`
        ${figure(`Simulated ${simulated}`, prefixed("~", formatUsd(simulated_cost)))}
        ${figure(`Actual ${actual}`, formatUsd(actual_cost), true)}
        ${figure("Difference", `${prefixed(sign, formatUsd(diff))} (${prefixed(sign, formatPct(diff_pct))})`)}
      `}
      <span class="ttl-estimate-detail">
        ${pauseSummary(result, simulated)}${agents_cost !== null && agents_cost > 0 && ` · sub-agents ${formatUsd(agents_cost)} as billed`}
      </span>
    </div>
  `;
}

interface CacheTtlStripProps {
  transcriptExists: boolean;
  loading: boolean;
  error: string | null;
  result: CacheTtlComparison | null;
  /** The TTL currently shown; the actual one when null. */
  selected: CacheTtl | null;
  onCompare: () => void;
  onSelect: (ttl: CacheTtl) => void;
}

/**
 * Cache TTL comparison strip (presentational only — no fetching). Starts as a
 * button; once there is a result, it becomes a 5m/1h switch with a verdict,
 * plus a row of estimated costs while the other TTL is selected. The button
 * stays when the transcript is ahead of its import, so it can be pressed again.
 */
export function CacheTtlStrip({
  transcriptExists,
  loading,
  error,
  result,
  selected,
  onCompare,
  onSelect,
}: CacheTtlStripProps) {
  const expired = !transcriptExists || result?.reason === "transcript_missing";
  const compared = !expired && !loading && !error ? result : null;
  const usable = compared?.status === "ok";
  const actual = compared?.actual_ttl ?? null;
  const shown = usable ? (selected ?? actual) : actual;
  // An active session is briefly ahead of its import, so this one can be retried
  const retryable = compared?.reason === "totals_mismatch";

  let status: unknown = null;
  if (expired) status = expiredNote();
  else if (loading) status = html`<span class="ttl-note">Comparing TTLs…</span>`;
  else if (compared) status = usable ? verdictNote(compared) : unavailableNote(compared.reason);

  return html`
    <div class="ttl-strip">
      <span class="ttl-label" title=${HELP}>Cache TTL ${icon("info")}</span>
      <span id="ttl-help" hidden>${HELP}</span>
      ${compared && !retryable
        ? ttlSwitch(compared, shown, onSelect)
        : html`
            <button
              type="button"
              class="btn btn-secondary ttl-compare-btn"
              disabled=${expired || loading}
              aria-describedby=${expired ? "ttl-expired-note" : "ttl-help"}
              onClick=${onCompare}
            >
              Compare 5m / 1h
            </button>
          `}
      <!-- Always rendered: screen readers only announce changes inside an existing live region -->
      <div class="ttl-status" role="status">${status}</div>
      ${!expired &&
      !loading &&
      error &&
      html`<span class="ttl-note error" role="alert"><span><b>Comparison failed, try again:</b> <span>${error}</span></span></span>`}
    </div>
    ${compared && usable && actual && shown !== actual && estimateRow(compared, actual)}
  `;
}
