import { fetchCacheTtl } from "../api/client";
import type { CacheTtl, CacheTtlComparison, CacheTtlTurn } from "../../../src/shared/types";

/** State of the Context tab's cache TTL comparison. */
export interface CacheTtlState {
  loading: boolean;
  error: string | null;
  result: CacheTtlComparison | null;
  /** The TTL picked in the switch; the actual one when null. */
  selected: CacheTtl | null;
}

export const NO_COMPARISON: CacheTtlState = { loading: false, error: null, result: null, selected: null };

function errorMessage(err: unknown): string {
  // fetch() rejects with a TypeError when it gets no response at all
  if (err instanceof TypeError) return "no response from claude-monitor. Check that it's still running";
  const status = /^API (\d+)/.exec(err instanceof Error ? err.message : "")?.[1];
  return status ? `the server returned an error (${status})` : "the server's response couldn't be read";
}

/**
 * Requests a session's comparison and reports each new state to `onChange`.
 * Returns a function that makes a response still on its way be ignored.
 */
export function requestComparison(
  sessionId: string,
  onChange: (state: CacheTtlState) => void,
): () => void {
  let cancelled = false;
  onChange({ ...NO_COMPARISON, loading: true });
  fetchCacheTtl(sessionId).then(
    (result) => {
      if (!cancelled) onChange({ ...NO_COMPARISON, result });
    },
    (err) => {
      if (!cancelled) onChange({ ...NO_COMPARISON, error: errorMessage(err) });
    },
  );
  return () => {
    cancelled = true;
  };
}

export interface ShownSimulation {
  simulated: CacheTtl;
  actual: CacheTtl;
  turns: CacheTtlTurn[];
}

/** What the chart should simulate, or null while it shows the actual cache reads. */
export function shownSimulation({ result, selected }: CacheTtlState): ShownSimulation | null {
  if (result?.status !== "ok" || !result.actual_ttl) return null;
  if (!selected || selected === result.actual_ttl) return null;
  return { simulated: selected, actual: result.actual_ttl, turns: result.turns };
}
