// E2E full (nightly) user journeys 9-10 (issue #215): the Context tab's cache
// TTL comparison. These drive the REAL built CLI/server (baseURL configured in
// playwright.config.ts). The boot seed has no transcript with a 5m/1h split, so
// they add large/large-session.jsonl. NOT tagged @smoke — that tag is reserved
// for journeys 1-4.
//
// Robustness rules applied throughout:
//  - Assert only on the added session, never on exact global totals.
//  - Prefer auto-retrying expect() over fixed waits.
//  - The chart is a canvas, so assert on its legend, never on pixels.
//  - The describe mutates the DB (adds a session), so it is serial and restores
//    the exact two-corpus baseline on teardown.
import { test, expect, type Page } from '@playwright/test';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clearDbViaApi, reimportViaApi, restoreBaseline } from '../helpers/journeys.js';
import { PROJECTS_DIR } from '../helpers/paths.js';

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../fixtures/large/large-session.jsonl',
);

// A 1h session. On 5m, one more pause outlives the cache; another outlives both TTLs.
const SESSION_ID = '59c895d6-138e-4155-9c5e-e5c98fbce387';
const TRANSCRIPT = join(PROJECTS_DIR, `${SESSION_ID}.jsonl`);

/** Collects the page's cache TTL requests; each one makes the server read the transcript. */
function trackComparisons(page: Page): string[] {
  const urls: string[] = [];
  page.on('request', (req) => {
    if (req.url().endsWith('/cache-ttl')) urls.push(req.url());
  });
  return urls;
}

async function openContextTab(page: Page): Promise<void> {
  await page.goto(`#/session/${SESSION_ID}`);
  await page.getByRole('button', { name: 'Context', exact: true }).click();
  await expect(page.locator('.chart-canvas-wrap canvas')).toBeVisible();
}

test.describe('cache TTL comparison', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async ({ request }) => {
    mkdirSync(PROJECTS_DIR, { recursive: true });
    copyFileSync(FIXTURE, TRANSCRIPT);
    await reimportViaApi(request);
  });

  test.afterAll(async ({ request }) => {
    // Remove the extra transcript, then wipe + rebuild so the DB returns to the
    // exact two-corpus baseline (the added session is pruned).
    rmSync(TRANSCRIPT, { force: true });
    await clearDbViaApi(request);
    await restoreBaseline(request);
  });

  // ── J9 — Compare → verdict → simulate the other TTL → back ─────────────────
  test('J9 cache TTL: compare → verdict → simulate 5m → back to actual', async ({ page }) => {
    const comparisons = trackComparisons(page);
    // Hold the request until released, so the loading state can't be missed.
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/cache-ttl', async (route) => {
      await released;
      await route.continue();
    });

    const strip = page.locator('.ttl-strip');
    const compareBtn = strip.getByRole('button', { name: 'Compare 5m / 1h' });
    const status = strip.getByRole('status');
    const ttl5m = strip.getByRole('radio', { name: '5m' });
    const ttl1h = strip.getByRole('radio', { name: '1h actual' });
    const estimate = page.locator('.ttl-estimate');
    const legend = page.locator('.chart-legend .legend-item');
    const actualLegend = ['Context %', 'Cache read', 'Warning', 'Danger', 'Compaction'];

    // 1. Before the button is pressed: no comparison, and nothing was requested.
    await openContextTab(page);
    await expect(compareBtn).toBeEnabled();
    await expect(status).toBeEmpty();
    await expect(strip.getByRole('radio')).toHaveCount(0);
    await expect(legend).toHaveText(actualLegend);
    expect(comparisons).toHaveLength(0);

    // 2. Pressing it shows a loading state, then the actual TTL and the verdict.
    await compareBtn.click();
    await expect(status).toHaveText('Comparing TTLs…');
    await expect(compareBtn).toBeDisabled();
    release();
    await expect(status).toHaveText('Consider 5m: would save ~$0.78 (10%)');
    await expect(ttl1h).toBeChecked();
    await expect(ttl5m).not.toBeChecked();
    await expect(compareBtn).toHaveCount(0);
    await expect(estimate).toHaveCount(0);
    await expect(legend).toHaveText(actualLegend);

    // 3. The other TTL adds the estimate row and the simulated chart.
    await ttl5m.click();
    await expect(ttl5m).toBeChecked();
    await expect(ttl1h).not.toBeChecked();
    await expect(estimate.locator('.ttl-figure-label')).toHaveText([
      'Simulated 5m',
      'Actual 1h',
      'Difference',
    ]);
    await expect(estimate.locator('.ttl-figure-value')).toHaveText([
      '~$7.43',
      '$8.22',
      '−$0.78 (−10%)',
    ]);
    await expect(estimate).toContainText('1 additional pause would have outlived the cache');
    await expect(legend).toHaveText([
      'Context %',
      'Cache read (simulated 5m)',
      'Actual 1h',
      'Warning',
      'Danger',
      'Compaction',
      '5m cache expired',
      'Expired on both',
    ]);

    // 4. Switching back restores the actual chart; the verdict stays.
    await ttl1h.click();
    await expect(ttl1h).toBeChecked();
    await expect(estimate).toHaveCount(0);
    await expect(legend).toHaveText(actualLegend);
    await expect(status).toHaveText('Consider 5m: would save ~$0.78 (10%)');

    // Switching reuses the one response.
    expect(comparisons).toHaveLength(1);
  });

  // ── J10 — Transcript deleted → comparison unavailable ──────────────────────
  test('J10 cache TTL: deleted transcript → disabled button with expired note', async ({ page }) => {
    const comparisons = trackComparisons(page);
    const strip = page.locator('.ttl-strip');
    const compareBtn = strip.getByRole('button', { name: 'Compare 5m / 1h' });

    await openContextTab(page);
    await expect(compareBtn).toBeEnabled();

    rmSync(TRANSCRIPT);
    await page.reload();

    await expect(compareBtn).toBeDisabled();
    await expect(strip.getByRole('status')).toHaveText(
      "Transcript expired, so the comparison isn't available for this session",
    );
    // Re-importing can't bring the transcript back, so it isn't suggested.
    await expect(strip).not.toContainText(/re-import/i);
    await expect(strip.getByRole('link')).toHaveCount(0);
    expect(comparisons).toHaveLength(0);
  });
});
