import { useState, useEffect, useRef } from "preact/hooks";
import { html } from "htm/preact";
import {
  activeRangeLabel,
  isCalendarDate,
  presetHint,
  type ActivePreset,
  type ActiveRange,
} from "../lib/active-range";

// "Active" date-range filter for the session list. The generic `Dropdown`
// can't host a form section, so this mirrors its markup (`.dd-root` /
// `.dd-trigger` / `.dd-popover` / `.dd-option`) and its close behaviour
// (outside pointerdown, Esc).

const PRESET_OPTIONS: { value: ActivePreset; label: string }[] = [
  { value: "today", label: "Today" },
  { value: "yesterday", label: "Yesterday" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
];

const PRESET_VALUES: readonly string[] = PRESET_OPTIONS.map((o) => o.value);

export const ERR_EMPTY = "Pick both dates.";
export const ERR_INVALID = "Enter a full 4-digit year, e.g. 2026.";
export const ERR_REVERSED = "“To” is before “From”.";

/** Maps a popover option value to the range it selects: "any" → null, preset token → preset. */
export function rangeForOption(value: string): ActiveRange | null {
  if (PRESET_VALUES.includes(value)) {
    return { kind: "preset", preset: value as ActivePreset };
  }
  return null;
}

/** Validates a custom From/To draft (`YYYY-MM-DD`); returns the error message, or null when valid. */
export function validateCustomDraft(from: string, to: string): string | null {
  if (!from || !to) return ERR_EMPTY;
  // Typing "26" as the year gives "0026-…", which the URL parser rejects.
  if (!isCalendarDate(from) || !isCalendarDate(to)) return ERR_INVALID;
  // Zero-padded ISO dates compare correctly as strings.
  if (to < from) return ERR_REVERSED;
  return null;
}

function toLocalYmd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Dates the custom form opens with: the current custom range, else today (local) for both. */
export function initialDraft(value: ActiveRange | null, now: Date): { from: string; to: string } {
  if (value?.kind === "custom") return { from: value.from, to: value.to };
  const today = toLocalYmd(now);
  return { from: today, to: today };
}

function selectedOption(value: ActiveRange | null): string {
  if (!value) return "any";
  return value.kind === "preset" ? value.preset : "custom";
}

interface ActiveRangeFilterProps {
  value: ActiveRange | null;
  onChange: (r: ActiveRange | null) => void;
  now?: Date;
  // SSR test seams (no jsdom in this repo).
  defaultOpen?: boolean;
  defaultCustomOpen?: boolean;
  defaultDraft?: { from: string; to: string };
}

export function ActiveRangeFilter(props: ActiveRangeFilterProps) {
  const now = props.now ?? new Date();
  const [open, setOpen] = useState(props.defaultOpen ?? false);
  const [customOpen, setCustomOpen] = useState(props.defaultCustomOpen ?? false);
  const [draft, setDraft] = useState<{ from: string; to: string }>(
    props.defaultDraft ?? { from: "", to: "" }
  );
  const rootRef = useRef<HTMLDivElement>(null);

  function close() {
    setOpen(false);
    setCustomOpen(false);
  }

  useEffect(() => {
    if (!open) return;
    const handler = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        close();
      }
    };
    // On the document, not the root: clicking "Custom range…" or Cancel moves
    // focus to <body>, where a root-level handler would never see Esc.
    const keyHandler = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("pointerdown", handler);
    document.addEventListener("keydown", keyHandler);
    return () => {
      document.removeEventListener("pointerdown", handler);
      document.removeEventListener("keydown", keyHandler);
    };
  }, [open]);

  function toggle() {
    if (open) close();
    else setOpen(true);
  }

  function selectOption(optionValue: string) {
    props.onChange(rangeForOption(optionValue));
    close();
  }

  function toggleCustom() {
    if (customOpen) {
      setCustomOpen(false);
      return;
    }
    setDraft(initialDraft(props.value, now));
    setCustomOpen(true);
  }

  function apply() {
    if (validateCustomDraft(draft.from, draft.to)) return;
    props.onChange({ kind: "custom", from: draft.from, to: draft.to });
    close();
  }

  const isSet = props.value != null;
  const label = props.value ? activeRangeLabel(props.value, now) : "Any time";
  const selected = selectedOption(props.value);
  const error = customOpen ? validateCustomDraft(draft.from, draft.to) : null;
  // Empty and malformed dates mark their own field; a reversed range marks "To".
  const fromInvalid = error != null && !isCalendarDate(draft.from);
  const toInvalid = error != null && (error === ERR_REVERSED || !isCalendarDate(draft.to));

  const option = (value: string, text: string, trailing?: string) => html`
    <div
      class=${`dd-option${selected === value ? " dd-option-selected" : ""}`}
      role="option"
      aria-selected=${selected === value}
      onClick=${() => selectOption(value)}
    >
      ${text}
      ${trailing != null && html`<span class="dd-trailing">${trailing}</span>`}
    </div>
  `;

  return html`
    <div
      class=${`dd-root${open ? " dd-open" : ""}${isSet ? " dd-range-set" : ""}`}
      ref=${rootRef}
    >
      <button
        class="dd-trigger"
        type="button"
        onClick=${toggle}
        aria-label=${`Filter by activity date: ${label}`}
        title="Filter by activity date"
      >
        <svg
          class="cal"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          aria-hidden="true"
        >
          <rect x="2" y="3" width="12" height="11" rx="2" />
          <path d="M2 6.5h12M5.5 1.5v3M10.5 1.5v3" />
        </svg>
        <span class="dd-prefix">Active ·</span>
        <span class="dd-trigger-label">${label}</span>
        <span class="dd-caret" aria-hidden="true">▾</span>
      </button>
      ${open &&
        html`
          <div class="dd-popover range">
            <div role="listbox" aria-label="Activity date">
              ${option("any", "Any time")}
              ${PRESET_OPTIONS.map((p) => option(p.value, p.label, presetHint(p.value, now)))}
              <div class="dd-divider" role="separator"></div>
              <div
                class=${`dd-option${selected === "custom" ? " dd-option-selected" : ""}`}
                role="option"
                aria-selected=${selected === "custom"}
                aria-expanded=${customOpen}
                onClick=${toggleCustom}
              >
                Custom range…
                <span class="dd-trailing" aria-hidden="true">${customOpen ? "▴" : "▾"}</span>
              </div>
            </div>
            ${customOpen &&
              html`
                <div class="range-custom">
                  <div class="range-fields">
                    <div class="range-field">
                      <label for="active-range-from">From</label>
                      <input
                        id="active-range-from"
                        type="date"
                        class=${fromInvalid ? "invalid" : undefined}
                        value=${draft.from}
                        onInput=${(e: Event) =>
                          setDraft({ ...draft, from: (e.target as HTMLInputElement).value })}
                      />
                    </div>
                    <div class="range-field">
                      <label for="active-range-to">To</label>
                      <input
                        id="active-range-to"
                        type="date"
                        class=${toInvalid ? "invalid" : undefined}
                        value=${draft.to}
                        onInput=${(e: Event) =>
                          setDraft({ ...draft, to: (e.target as HTMLInputElement).value })}
                      />
                    </div>
                  </div>
                  ${error
                    ? html`<div class="range-hint err" role="alert">${error}</div>`
                    : html`<div class="range-hint">Local days, both ends inclusive.</div>`}
                  <div class="range-actions">
                    <button
                      class="btn btn-secondary"
                      type="button"
                      onClick=${() => setCustomOpen(false)}
                    >
                      Cancel
                    </button>
                    <button class="btn" type="button" disabled=${error != null} onClick=${apply}>
                      Apply
                    </button>
                  </div>
                </div>
              `}
          </div>
        `}
    </div>
  `;
}
