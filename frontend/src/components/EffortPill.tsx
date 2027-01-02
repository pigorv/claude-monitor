import { html } from "htm/preact";

// Levels that get the stronger look. Any other level, including ones Claude
// Code adds later, keeps the base look and still shows its text.
const STRONG_EFFORTS: readonly string[] = ["xhigh", "max"];

interface EffortPillProps {
  efforts?: string[];
}

/** Reasoning effort used in the session: `high`, or `high → xhigh` when it
 *  changed. Like the model pill, the look follows the last level. */
export function EffortPill({ efforts }: EffortPillProps) {
  if (!efforts || efforts.length === 0) return null;
  const strong = STRONG_EFFORTS.includes(efforts[efforts.length - 1]);

  return html`
    <span class=${strong ? "effort-pill strong" : "effort-pill"} title="Reasoning effort">
      ${efforts.map((level, i) => html`
        ${i > 0 ? html`<span class="model-switch">→</span>` : null}${level}
      `)}
    </span>
  `;
}
