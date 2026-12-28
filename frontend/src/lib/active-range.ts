// "Active" date-range model for the session list filter.
//
// The URL `active` param stores either a relative preset token
// (`today|yesterday|7d|30d`) or an absolute custom range of local calendar
// dates (`YYYY-MM-DD..YYYY-MM-DD`, both days inclusive). The client resolves a
// range to local-midnight bounds: `from` = 00:00 of the first day, `to` =
// 00:00 of the day AFTER the last day (exclusive). Callers send both as
// `Date.toISOString()` to the API as `active_from` / `active_to`.
//
// All day arithmetic goes through the local `new Date(y, m, d)` constructor so
// it stays correct across DST transitions — never add/subtract 86_400_000 ms.
// Labels use a fixed month table instead of `toLocaleDateString` so output is
// deterministic across environments.

export type ActivePreset = "today" | "yesterday" | "7d" | "30d";

export type ActiveRange =
  | { kind: "preset"; preset: ActivePreset }
  // `from` / `to` are `YYYY-MM-DD` local calendar dates, both inclusive, from <= to.
  | { kind: "custom"; from: string; to: string };

const PRESETS: readonly ActivePreset[] = ["today", "yesterday", "7d", "30d"];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

// Parse a `YYYY-MM-DD` string into a local-midnight Date, or null when it is
// malformed or not a real calendar date (e.g. `2026-02-30`, `2026-13-01`).
function parseLocalDate(s: string): Date | null {
  const m = DATE_RE.exec(s);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  const date = new Date(y, mo, d);
  if (date.getFullYear() !== y || date.getMonth() !== mo || date.getDate() !== d) return null;
  return date;
}

/** True for a `YYYY-MM-DD` string that `parseActiveToken` accepts as a range end. */
export function isCalendarDate(s: string): boolean {
  return parseLocalDate(s) !== null;
}

function startOfDay(d: Date, offsetDays = 0): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offsetDays);
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function monthDay(d: Date): string {
  return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
}

export function parseActiveToken(token: string | null | undefined): ActiveRange | null {
  if (!token) return null;
  if ((PRESETS as readonly string[]).includes(token)) {
    return { kind: "preset", preset: token as ActivePreset };
  }
  const parts = token.split("..");
  if (parts.length !== 2) return null;
  const [from, to] = parts;
  if (!parseLocalDate(from) || !parseLocalDate(to)) return null;
  // Zero-padded ISO dates compare correctly as strings.
  if (to < from) return null;
  return { kind: "custom", from, to };
}

export function serializeActiveRange(r: ActiveRange): string {
  return r.kind === "preset" ? r.preset : `${r.from}..${r.to}`;
}

export function resolveActiveRange(r: ActiveRange, now: Date = new Date()): { from: Date; to: Date } {
  if (r.kind === "custom") {
    // parseActiveToken guarantees valid dates; fall back to "today" defensively.
    const from = parseLocalDate(r.from) ?? startOfDay(now);
    const last = parseLocalDate(r.to) ?? from;
    return { from, to: startOfDay(last, 1) };
  }
  switch (r.preset) {
    case "today":
      return { from: startOfDay(now), to: startOfDay(now, 1) };
    case "yesterday":
      return { from: startOfDay(now, -1), to: startOfDay(now) };
    case "7d":
      return { from: startOfDay(now, -6), to: startOfDay(now, 1) };
    case "30d":
      return { from: startOfDay(now, -29), to: startOfDay(now, 1) };
  }
}

const PRESET_LABELS: Record<ActivePreset, string> = {
  today: "Today",
  yesterday: "Yesterday",
  "7d": "Last 7 days",
  "30d": "Last 30 days",
};

// Custom ranges render as "Nov 1 – Nov 7" (single day: "Nov 1"). When either
// end falls outside `now`'s year, or the two ends are in different years, both
// ends get the year appended: "Dec 28, 2025 – Jan 3, 2026".
export function activeRangeLabel(r: ActiveRange, now: Date = new Date()): string {
  if (r.kind === "preset") return PRESET_LABELS[r.preset];
  const from = parseLocalDate(r.from);
  const to = parseLocalDate(r.to);
  if (!from || !to) return "";
  const y = now.getFullYear();
  const withYear = from.getFullYear() !== y || to.getFullYear() !== y;
  const fmt = (d: Date) => (withYear ? `${monthDay(d)}, ${d.getFullYear()}` : monthDay(d));
  return sameDay(from, to) ? fmt(from) : `${fmt(from)} – ${fmt(to)}`;
}

// The resolved local dates of a preset, as a short dropdown hint:
// "Dec 14", "Dec 8 – 14" (same month), "Nov 15 – Dec 14" (spanning months).
export function presetHint(preset: ActivePreset, now: Date = new Date()): string {
  const { from, to } = resolveActiveRange({ kind: "preset", preset }, now);
  const last = startOfDay(to, -1);
  if (sameDay(from, last)) return monthDay(from);
  const sameMonth = from.getFullYear() === last.getFullYear() && from.getMonth() === last.getMonth();
  return sameMonth ? `${monthDay(from)} – ${last.getDate()}` : `${monthDay(from)} – ${monthDay(last)}`;
}

// The local calendar day of `iso` relative to `now`, for mid-sentence use
// ("active yesterday 4:40pm"): "today", "yesterday", otherwise "Dec 11",
// with the year when it isn't the current one ("Dec 11, 2025").
// Returns "" for an unparseable timestamp.
export function formatActiveDay(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  if (sameDay(d, now)) return "today";
  if (sameDay(d, startOfDay(now, -1))) return "yesterday";
  return d.getFullYear() === now.getFullYear() ? monthDay(d) : `${monthDay(d)}, ${d.getFullYear()}`;
}
