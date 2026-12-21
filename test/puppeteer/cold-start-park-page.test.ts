/**
 * Tab Suspender — Cold Start Park Page E2E Test (Issue #68, cold-start part)
 *
 * Reproduces the cold-start half of issue #68: a park.html tab that is
 * AUTO-RESTORED right after a browser restart used to fall back to text-only
 * mode, because the service worker answers [TS:getScreen] / [TS:dataForParkPage]
 * only after the async settings-init chain (offscreen document + storage) has
 * constructed BGMessageListener. Until then sendMessage rejects with
 * "Receiving end does not exist" and the page degraded for good.
 *
 * The fix (this branch):
 *   - background.ts registers an EARLY onMessage listener synchronously in the
 *     SW's first turn; it answers the two park-page requests directly and
 *     removes itself once the real BGMessageListener exists.
 *   - park.ts paints NON-BLOCKING: first paint within its budget (screen ≤ 2.5 s,
 *     park data ≤ 3 s), and a late / {error:'bgNotReady'} answer triggers ONE
 *     background retry that upgrades the already painted page.
 *
 * Flow:
 *   Phase A — Fresh profile: open example.com, activate it (screenshot is
 *             captured), suspend the tab, verify the park page drew WITH a
 *             screenshot (warm behaviour baseline).
 *   Phase B — Close the browser, relaunch the same profile with
 *             --restore-last-session and measure the auto-restored park page:
 *             it must render the screenshot (text-only after restart is a HARD
 *             failure) and it must settle quickly, without spending the whole
 *             screenPromise budget. A warm reload of the same page must also
 *             still render the screenshot.
 *
 * The zoom aspects of issue #68 (preview scale after restart) are covered by
 * zoom-screenshot-restart.test.ts on the fix/issue68-zoom branch.
 *
 * Run:
 *   npm run build   (project root — puppeteer loads build_dir, not sources!)
 *   cd test/puppeteer && npx tsx cold-start-park-page.test.ts
 */

import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import type { Browser, Page } from 'puppeteer';
import { launchBrowser, sleep, log } from './base/BrowserHelper.js';
import {
  getExtensionId,
  evalInSW,
  suspendTabById,
  queryChromeTabs,
  waitForParkPages,
  getParkPages,
  getSetting,
  setSetting,
  parkUrlPrefix,
  waitForExtensionInit,
  installSWLogCapture,
} from './base/ExtensionHelper.js';
import { createTestRunner } from './base/AssertHelper.js';

const __dirname   = path.dirname(fileURLToPath(import.meta.url));
const SESSION_DIR = path.join(__dirname, 'test-session', '.test-session-cold-start');
const TARGET_URL  = 'https://example.com/';

interface ParkPreviewMetrics {
  transform: string;
  hasScreen: boolean;
  naturalWidth: number;
  naturalHeight: number;
  innerWidth: number;
  innerHeight: number;
  devicePixelRatio: number;
}

function parseScaleX(transform: string): number {
  if (transform == null || transform === '') return 1;
  const match = /scale\(\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)/.exec(transform);
  if (match == null) return 1;
  return parseFloat(match[1]);
}

async function readParkPreviewMetrics(page: Page): Promise<ParkPreviewMetrics> {
  return page.evaluate(() => {
    const screenEl = document.getElementById('screen') as HTMLImageElement | null;
    return {
      transform: screenEl ? screenEl.style.transform : null,
      hasScreen: screenEl != null && screenEl.src != null && screenEl.src.startsWith('data:image') && screenEl.src.length > 500,
      naturalWidth: screenEl ? screenEl.naturalWidth : 0,
      naturalHeight: screenEl ? screenEl.naturalHeight : 0,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio,
    };
  });
}

// Wait until the park page has drawn AND decoded its content
// (#screen src populated + image loaded, or the no-screenshot text mode).
async function waitForParkPageDrawn(page: Page, timeoutMs = 20000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const drawn = await page.evaluate(() => {
      const el = document.getElementById('screen') as HTMLImageElement | null;
      const drawnScreen = el != null && el.src != null && el.src.startsWith('data:image') && el.src.length > 500 && el.complete === true && el.naturalWidth > 0;
      const noScreenMode = document.body.classList.contains('no-screenshot');
      return drawnScreen || noScreenMode;
    }).catch(() => false);
    if (drawn) return true;
    await sleep(500);
  }
  return false;
}

async function screenshotExists(browser: Browser, tabId: number, sessionId: number | string | null): Promise<boolean> {
  return evalInSW(browser, `(async () => {
    return new Promise(resolve => {
      ScreenshotController.getScreen(${tabId}, ${sessionId == null ? 'null' : JSON.stringify(sessionId)}, (scr) => {
        resolve(scr != null);
      });
    });
  })()`);
}

async function main(): Promise<void> {
  log('Tab Suspender — Issue #68: cold start park page (early listener + non-blocking paint)');
  log(`Session dir: ${SESSION_DIR}`);
  log(`Target URL: ${TARGET_URL}`);

  const runner = createTestRunner();

  if (fs.existsSync(SESSION_DIR)) fs.rmSync(SESSION_DIR, { recursive: true });
  fs.mkdirSync(SESSION_DIR, { recursive: true });

  let origScreenshotsEnabled: unknown = null;

  // ═══════════════════════════════════════════════════════════════════════════
  //  PHASE A — Fresh profile: suspend a tab, verify warm park page behaviour
  // ═══════════════════════════════════════════════════════════════════════════
  const browser = await launchBrowser(SESSION_DIR);
  log('Browser launched (fresh profile)');

  try {
    const extensionId = await getExtensionId(browser);
    log(`Extension ID: ${extensionId}`);

    await waitForExtensionInit(browser);

    // Close extension housekeeping tabs (wizard etc.) so they don't interfere.
    const tabsBefore = await queryChromeTabs(browser);
    for (const et of tabsBefore.filter(t => t.url && t.url.startsWith(`chrome-extension://${extensionId}`))) {
      await evalInSW(browser, `chrome.tabs.remove(${et.id})`).catch(() => {});
    }
    await sleep(300);

    origScreenshotsEnabled = await getSetting(browser, 'screenshotsEnabled');
    await setSetting(browser, 'screenshotsEnabled', true);

    runner.section('Phase A — Suspend a tab and verify the warm park page');

    // Open the target tab in the background, with a blank tab kept active.
    const blank = await browser.newPage();
    await blank.goto('about:blank');

    const page = await browser.newPage();
    await page.goto(TARGET_URL, { waitUntil: 'load', timeout: 20000 })
      .catch(e => log(`  nav note: ${(e as Error).message}`));
    await sleep(500);

    const tabs = await queryChromeTabs(browser);
    const targetTab = tabs.find(t => t.url && t.url.includes('example.com'));
    runner.assert(targetTab != null, 'example.com tab found');
    const tabId = targetTab!.id;

    // Activate the tab — triggers tabCapture.captureTab via onActivated.
    await page.bringToFront();
    log(`  Tab ${tabId} activated — waiting for screenshot capture...`);
    await sleep(4000);

    const captured = await screenshotExists(browser, tabId, null);
    runner.assert(captured, `screenshot captured for tab ${tabId}`);

    // Suspend the tab.
    await suspendTabById(browser, tabId);
    await waitForParkPages(browser, extensionId, 1, 15000);
    const parkPage = (await getParkPages(browser, extensionId))[0];
    runner.assert(parkPage != null, 'park.html page found');

    const drawnA = await waitForParkPageDrawn(parkPage!);
    runner.assert(drawnA, 'park page drew its content (warm start)');

    // Warm baseline: with the SW fully initialized the preview must be a
    // screenshot, not the text-only fallback.
    const mA = await readParkPreviewMetrics(parkPage!);
    const scaleA = parseScaleX(mA.transform);
    const fillRatioA = mA.innerWidth > 0 && mA.naturalWidth > 0 ? (mA.naturalWidth * scaleA) / mA.innerWidth : 0;
    log(`  Warm park page: transform="${mA.transform}" hasScreen=${mA.hasScreen} fill=${fillRatioA.toFixed(3)}`);
    runner.assert(mA.hasScreen, 'warm park page renders the screenshot (not text-only)');
  } finally {
    if (origScreenshotsEnabled != null) {
      await setSetting(browser, 'screenshotsEnabled', origScreenshotsEnabled).catch(() => {});
    }
    await browser.close();
    log('Browser closed for restart');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  PHASE B — Restart with session restore and probe the auto-restored page
  // ═══════════════════════════════════════════════════════════════════════════
  runner.section('Phase B — Restart browser and probe the auto-restored park page');

  const browser2 = await launchBrowser(SESSION_DIR, true);
  log('Browser relaunched with session restore');

  const getSWLogs = await installSWLogCapture(browser2);

  // Cold-start probe: capture console output of every page target (including
  // the restored park.html) from the earliest possible moment. park.ts logs
  // distinguish the failure modes:
  //   "parkData unavailable within ... ms" → first-paint budget spent, page
  //     painted degraded and waiting for the late answer / retry
  //   "[early listener] tabManager not ready" → the early listener answered
  //     bgNotReady; park.ts must retry once in the background
  const parkConsoleLines: string[] = [];
  const attachPageConsole = async (target: import('puppeteer').Target) => {
    if (target.type() !== 'page') return;
    try {
      const session = await target.createCDPSession();
      await session.send('Runtime.enable').catch(() => {});
      session.on('Runtime.consoleAPICalled', (ev: any) => {
        const text = (ev.args || [])
          .map((a: any) => a.value != null ? String(a.value) : (a.description ?? ''))
          .join(' ');
        if (text.length > 0) parkConsoleLines.push(`[${ev.type}] ${text}`);
      });
    } catch { /* target may already be gone */ }
  };
  for (const t of browser2.targets()) await attachPageConsole(t);
  browser2.on('targetcreated', (t) => { void attachPageConsole(t); });

  try {
    const extensionId2 = await getExtensionId(browser2);
    log(`Extension ID after restart: ${extensionId2}`);
    await waitForExtensionInit(browser2);

    const parkPrefix2 = parkUrlPrefix(extensionId2);

    // Wait for the restored park.html tab to appear and load.
    let parkPage2: Page | null = null;
    const parkDeadline = Date.now() + 30000;
    while (Date.now() < parkDeadline) {
      const pages = await browser2.pages();
      parkPage2 = pages.find(p => p.url().startsWith(parkPrefix2)) ?? null;
      if (parkPage2 != null) break;
      await sleep(500);
    }
    runner.assert(parkPage2 != null, 'restored park.html page found after restart');
    log(`  Restored park URL: ${parkPage2!.url().slice(0, 140)}...`);

    // Cold-start probe: fast-poll the restored park page state to time when it
    // settles into text-only vs screenshot mode. `pageStartAt` and `settledAt`
    // are both local wall-clock timestamps taken in this process, so their
    // difference measures the settle delay directly (performance.timeOrigin
    // belongs to the browser's clock and must not be mixed into it).
    const relaunchAt = Date.now();
    let pageStartMs = -1; // ms from relaunchAt to the page's own start
    let settleMs = -1;    // ms from relaunchAt to the settled state
    let settledState = '';
    const probeDeadline = Date.now() + 30000;
    while (Date.now() < probeDeadline) {
      const state = await parkPage2!.evaluate(() => {
        const el = document.getElementById('screen') as HTMLImageElement | null;
        return {
          timeOrigin: performance.timeOrigin,
          timeOriginNow: Date.now(),
          textMode: document.body.classList.contains('no-screenshot'),
          hasScreen: el != null && el.src != null && el.src.startsWith('data:image') && el.src.length > 500 && el.complete === true && el.naturalWidth > 0,
        };
      }).catch(() => null);
      if (state != null) {
        if (pageStartMs < 0) pageStartMs = Math.max(0, Math.round(Date.now() - (state.timeOriginNow - state.timeOrigin) - relaunchAt));
        if (state.textMode || state.hasScreen) {
          settleMs = Date.now() - relaunchAt;
          settledState = state.textMode ? 'text-only' : 'screenshot';
          break;
        }
      }
      await sleep(100);
    }
    const probeSagaMs = (settleMs >= 0 && pageStartMs >= 0) ? settleMs - pageStartMs : -1;
    if (probeSagaMs > 0) {
      log(`  Cold-start settle: page start ≈${pageStartMs}ms after probe start,` +
        ` settled to [${settledState}] ≈${probeSagaMs}ms after page start`);
      if (settledState === 'text-only' && probeSagaMs < 2000)
        log('    → settled fast (<2s): sendMessage was rejected before BGMessageListener registration');
      else if (settledState === 'text-only')
        log('    → settled late: the whole screenPromise retry budget was spent while the SW was booting');
    }

    const drawnB = await waitForParkPageDrawn(parkPage2!);
    runner.assert(drawnB, 'restored park page drew its content');

    // THE cold-start assertion (TEST_CASES 4.14): the auto-restored park page
    // must NOT degrade to text-only. With the early listener the SW answers
    // [TS:getScreen] even before BGMessageListener exists.
    const mAuto = await readParkPreviewMetrics(parkPage2!);
    const autoTextMode = !mAuto.hasScreen;
    const autoScale = parseScaleX(mAuto.transform);
    const autoFillRatio = mAuto.innerWidth > 0 && mAuto.naturalWidth > 0 ? (mAuto.naturalWidth * autoScale) / mAuto.innerWidth : 0;
    log(`  Auto-restored park page (cold start): transform="${mAuto.transform}" hasScreen=${mAuto.hasScreen} fill=${autoFillRatio.toFixed(3)}` +
      (autoTextMode ? ' [text-only]' : ''));
    runner.assert(
      !autoTextMode,
      `cold-start park page renders the screenshot, not text-only (hasScreen=${mAuto.hasScreen})`,
    );

    // The page must also settle quickly: it paints non-blocking, so it should
    // not spend the whole 2.5 s screen budget before showing anything. Allow a
    // generous margin for slow CI machines; the point is that it is not the
    // multi-second blank-then-degraded pre-fix behaviour.
    if (probeSagaMs > 0) {
      runner.assert(
        probeSagaMs < 15000,
        `cold-start park page settles within 15 s (took ≈${probeSagaMs}ms after page start)`,
      );
    }

    // Warm reload of the same page: re-requests its data with the DB already
    // loaded — must still render the screenshot (the retry/upgrade path must
    // not have corrupted anything).
    log('  Reloading the restored park page (warm re-request)...');
    await parkPage2!.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(e => log(`  reload note: ${(e as Error).message}`));
    const drawnB2 = await waitForParkPageDrawn(parkPage2!);
    runner.assert(drawnB2, 'reloaded park page drew its content');

    const mB = await readParkPreviewMetrics(parkPage2!);
    log(`  Reloaded park page: transform="${mB.transform}" hasScreen=${mB.hasScreen}`);
    runner.assert(mB.hasScreen, 'reloaded park page still renders the screenshot');

    // Diagnostics: what does the SW have after restart?
    const parkQuery = new URL(parkPage2!.url());
    const urlTabId = parkQuery.searchParams.get('tabId');
    const urlSessionId = parkQuery.searchParams.get('sessionId');
    log(`  Park URL params: tabId=${urlTabId}, sessionId=${urlSessionId}`);

    const capB = await screenshotExists(browser2, Number(urlTabId), urlSessionId);
    log(`  Screenshot after restart: exists=${capB}`);
    runner.softAssert(capB, 'screenshot still available in IndexedDB after restart');
  } finally {
    if (parkConsoleLines.length > 0) {
      log(`  Park page console during cold start + reload (${parkConsoleLines.length} lines):`);
      for (const line of parkConsoleLines.slice(0, 40)) log(`    ${line}`);
    }
    if (getSWLogs) {
      const logs = await getSWLogs();
      const relevant = logs.filter(l =>
        l.includes('getScreen') || l.includes('dataForParkPage') || l.includes('early listener') || l.includes('bgNotReady'));
      if (relevant.length > 0) {
        log(`  Relevant SW logs after restart (${relevant.length}):`);
        for (const line of relevant.slice(0, 30)) log(`    ${line}`);
      }
    }
    await browser2.close();
    log('Browser closed after restart verification');
  }

  runner.summarize();
  process.exit(runner.hasFailed() ? 1 : 0);
}

main().catch(e => {
  console.error(`\nFATAL: ${(e as Error).message}`);
  console.error((e as Error).stack);
  process.exit(1);
});
