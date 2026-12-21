/**
 * Tab Suspender — Zoom Screenshot Restart E2E Test
 *
 * Reproduces issue #68: "Screenshot preview drawn at 1/zoom size after browser
 * restart (zoomFactor lost, pixRat kept)".
 *
 * Reported flow:
 *   1. Set a site (e.g. youtube.com) to 200% zoom.
 *   2. Suspend the tab.
 *   3. Restart Chrome and let the tab restore.
 *   4. Open the tab: the preview covers only the top-left quarter of the page.
 *
 * Root cause (per the issue and code reading):
 *   - At capture time `pixRat` (= window.devicePixelRatio, which in Chrome
 *     INCLUDES the tab zoom) is persisted in IndexedDB together with the
 *     screenshot (ScreenshotController.addScreen) — it survives the restart.
 *   - `zoomFactor` lives only in the volatile in-memory TabInfo
 *     (TabCapture._captureTab → chrome.tabs.getZoom callback). TabInfos are
 *     persisted to chrome.storage.local only by the 10-second common loop
 *     (TabManager.startCommonLoop → storeTabInfos). A user who suspends a tab
 *     and restarts the browser (the exact steps from the issue) closes the
 *     browser before the next loop tick, so the persisted copy never gets the
 *     zoomFactor. After the restart loadTabInfos() restores that stale copy →
 *     zoomFactor is undefined.
 *   - park.ts cssScale() computes: scale = 1/pixRat × zoomFactor.
 *     Before the restart this compensates the zoom (2/2 = 1 → full-size preview).
 *     After the restart the zoomFactor is lost, so scale = 1/pixRat = 1/zoom →
 *     the preview is drawn at half width / quarter area.
 *
 * The test reproduces the user's steps deterministically: the 10-second
 * persistence loop is frozen BEFORE the zoom capture (equivalent to the
 * browser being closed within the 10 s window between storeTabInfos ticks —
 * without this the tick timing makes the repro flaky). The in-memory
 * zoomFactor still works before the restart, only the persisted copy is stale.
 *
 * Flow:
 *   Phase A — Launch fresh profile, freeze the persistence loop, open
 *             example.com, set zoom to 200%, activate the tab so the
 *             screenshot is captured at that zoom, verify pixRat/zoomFactor
 *             state, suspend the tab, verify the park-page preview fills the
 *             viewport, verify the persisted chrome.storage copy does NOT yet
 *             contain the zoomFactor.
 *   Phase B — Close the browser, relaunch the same profile with
 *             --restore-last-session, and measure the restored park page's
 *             preview scale. Correct behaviour: preview still fills the
 *             viewport. Bug (issue #68): preview is 1/zoom of the viewport
 *             (top-left quarter at 200% zoom).
 *
 * Run:
 *   npm run build   (project root — puppeteer loads build_dir, not sources!)
 *   cd test/puppeteer && npx tsx zoom-screenshot-restart.test.ts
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
const SESSION_DIR = path.join(__dirname, 'test-session', '.test-session-zoom-restart');
const TARGET_URL  = 'https://example.com/';
const ZOOM        = 2.0;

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

async function screenshotPixRat(browser: Browser, tabId: number, sessionId: number | string | null): Promise<{ exists: boolean; pixRat: number | null }> {
  return evalInSW(browser, `(async () => {
    return new Promise(resolve => {
      ScreenshotController.getScreen(${tabId}, ${sessionId == null ? 'null' : JSON.stringify(sessionId)}, (scr, pixRat) => {
        resolve({ exists: scr != null, pixRat: scr != null ? pixRat : null });
      });
    });
  })()`);
}

async function main(): Promise<void> {
  log('Tab Suspender — Issue #68: zoom screenshot preview after browser restart');
  log(`Session dir: ${SESSION_DIR}`);
  log(`Target URL: ${TARGET_URL}, zoom: ${ZOOM * 100}%`);

  const runner = createTestRunner();

  if (fs.existsSync(SESSION_DIR)) fs.rmSync(SESSION_DIR, { recursive: true });
  fs.mkdirSync(SESSION_DIR, { recursive: true });

  let origScreenshotsEnabled: unknown = null;

  // ═══════════════════════════════════════════════════════════════════════════
  //  PHASE A — Fresh profile: capture screenshot at 200% zoom, suspend, verify
  // ═══════════════════════════════════════════════════════════════════════════
  const browser = await launchBrowser(SESSION_DIR);
  log('Browser launched (fresh profile)');

  // Persisted park URL pieces so Phase B can correlate state across restart.
  let parkedUrl = '';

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

    runner.section(`Phase A — Capture screenshot at ${ZOOM * 100}% zoom and suspend`);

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

    // ─── Deterministic repro setup ───────────────────────────────────────────
    // Wait for the first storeTabInfos() tick so the persisted copy contains
    // the tab's entry WITHOUT the zoomFactor (it hasn't been captured yet) —
    // the same state a real user's profile has before suspending a tab.
    // Then freeze the 10-second persistence loop BEFORE the zoom capture.
    // This is equivalent to the user closing the browser within the window
    // between storeTabInfos() ticks (the exact steps from issue #68:
    // suspend → restart immediately). The in-memory TabInfo will still get
    // the zoomFactor (so the pre-restart preview is correct), but the
    // persisted copy will not.
    let blobReady = false;
    const blobDeadline = Date.now() + 20000;
    while (Date.now() < blobDeadline) {
      blobReady = await evalInSW<boolean>(browser, `(async () => {
        const result = await chrome.storage.local.get('tabInfos');
        return result.tabInfos != null && result.tabInfos.length > 0;
      })()`);
      if (blobReady) break;
      await sleep(500);
    }
    runner.assert(blobReady, 'tabInfos blob persisted by the common loop before zoom capture');

    const loopFrozen = await evalInSW<boolean>(browser, `(async () => {
      const handle = tabManager.commonInterval;
      if (handle != null) { clearInterval(handle); tabManager.commonInterval = null; return true; }
      return false;
    })()`);
    runner.assert(loopFrozen === true, 'tabInfos persistence loop frozen before zoom capture (emulates immediate restart after suspend)');
    log('  Persistence loop frozen — persisted tabInfos copy is now stale-by-design');

    // Set 200% zoom BEFORE activation so the capture happens at that zoom
    // (window.devicePixelRatio of the page includes the zoom factor).
    await evalInSW(browser, `chrome.tabs.setZoom(${tabId}, ${ZOOM})`);
    const zoomNow = await evalInSW<number>(browser, `chrome.tabs.getZoom(${tabId})`);
    runner.assert(Math.abs(zoomNow - ZOOM) < 1e-6, `tab zoom set to ${ZOOM} (got ${zoomNow})`);

    const pageDprAtZoom = await page.evaluate(() => window.devicePixelRatio);
    log(`  Page devicePixelRatio at zoom ${ZOOM}: ${pageDprAtZoom} (base dpr = ${pageDprAtZoom / ZOOM})`);

    // Activate the tab — triggers tabCapture.captureTab via onActivated.
    await page.bringToFront();
    log(`  Tab ${tabId} activated at ${ZOOM * 100}% zoom — waiting for screenshot capture...`);
    await sleep(4000);

    // pixRat persisted with the screenshot must include the zoom.
    const cap = await screenshotPixRat(browser, tabId, null);
    runner.assert(cap.exists, `screenshot captured for tab ${tabId}`);
    runner.assert(
      cap.pixRat != null && Math.abs(cap.pixRat - pageDprAtZoom) < 1e-6,
      `persisted pixRat includes zoom (pixRat=${cap.pixRat}, page dpr at zoom=${pageDprAtZoom})`,
    );

    // TabInfo.zoomFactor must be set by the getZoom callback in _captureTab.
    let zoomFactorStored: number | null = null;
    const zfDeadline = Date.now() + 5000;
    while (Date.now() < zfDeadline) {
      const infos = await evalInSW<Record<string, { _zoomFactor?: number }>>(browser, 'tabManager.getTabInfosCopy()');
      zoomFactorStored = infos?.[String(tabId)]?._zoomFactor ?? null;
      if (zoomFactorStored != null) break;
      await sleep(250);
    }
    runner.assert(
      zoomFactorStored != null && Math.abs(zoomFactorStored - ZOOM) < 1e-6,
      `TabInfo.zoomFactor set to ${ZOOM} in memory (got ${zoomFactorStored})`,
    );

    // Suspend the tab.
    await suspendTabById(browser, tabId);
    await waitForParkPages(browser, extensionId, 1, 15000);
    const parkPage = (await getParkPages(browser, extensionId))[0];
    runner.assert(parkPage != null, 'park.html page found');
    parkedUrl = parkPage.url();
    log(`  Park URL: ${parkedUrl.slice(0, 140)}...`);

    const drawnA = await waitForParkPageDrawn(parkPage);
    runner.assert(drawnA, 'park page drew its content before restart');

    const mA = await readParkPreviewMetrics(parkPage);
    const scaleA = parseScaleX(mA.transform);
    const displayedWidthA = mA.naturalWidth * scaleA;
    const fillRatioA = mA.innerWidth > 0 ? displayedWidthA / mA.innerWidth : 0;
    log(`  Park page metrics (before restart): transform="${mA.transform}" scale=${scaleA}`);
    log(`  natural=${mA.naturalWidth}x${mA.naturalHeight} inner=${mA.innerWidth}x${mA.innerHeight} dpr=${mA.devicePixelRatio}`);
    log(`  Displayed preview width = ${displayedWidthA}px vs viewport ${mA.innerWidth}px (fill ratio ${fillRatioA.toFixed(3)})`);

    // Baseline: before the restart the zoom compensation is applied — preview fills the viewport.
    runner.assert(
      fillRatioA > 0.9 && fillRatioA < 1.1,
      `before restart preview fills viewport (fill ratio ${fillRatioA.toFixed(3)}, transform "${mA.transform}")`,
    );

    // Verify the persisted chrome.storage.local copy is stale: it must NOT
    // contain the zoomFactor yet (last storeTabInfos tick predates the capture).
    const persistedDiag = await evalInSW<string>(browser, `(async () => {
      const result = await chrome.storage.local.get('tabInfos');
      const blob = result.tabInfos;
      if (blob == null) return JSON.stringify({ hasBlob: false });
      try {
        const json = await tabManager.decompress(tabManager.base64ToArrayBuffer(blob));
        const parsed = JSON.parse(json);
        const entry = parsed['${tabId}'] ?? null;
        return JSON.stringify({
          hasBlob: true,
          entryExists: entry != null,
          persistedZoomFactor: entry ? (entry._zoomFactor ?? null) : null,
        });
      } catch (e) {
        return JSON.stringify({ hasBlob: true, decompressError: String(e) });
      }
    })()`);
    log(`  Persisted tabInfos copy (stale by design): ${persistedDiag}`);
    const persisted = JSON.parse(persistedDiag) as { hasBlob: boolean; entryExists?: boolean; persistedZoomFactor?: number | null; decompressError?: string };
    runner.assert(persisted.hasBlob === true, 'tabInfos blob exists in chrome.storage.local');
    runner.softAssert(
      persisted.persistedZoomFactor !== ZOOM,
      `persisted copy does NOT contain the capture-time zoomFactor ${ZOOM} (got ${persisted.persistedZoomFactor}) — reproduces "zoomFactor lost, pixRat kept"`,
    );
  } finally {
    if (origScreenshotsEnabled != null) {
      await setSetting(browser, 'screenshotsEnabled', origScreenshotsEnabled).catch(() => {});
    }
    await browser.close();
    log('Browser closed for restart');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  PHASE B — Restart with session restore and measure the restored preview
  // ═══════════════════════════════════════════════════════════════════════════
  runner.section('Phase B — Restart browser and measure restored park page preview');

  const browser2 = await launchBrowser(SESSION_DIR, true);
  log('Browser relaunched with session restore');

  const getSWLogs = await installSWLogCapture(browser2);

  // Cold-start probe: capture console output of every page target (including
  // the restored park.html) from the earliest possible moment. park.ts logs
  // distinguish the failure modes:
  //   "[TS:getScreen]: attempt N/M failed" → message arrived before
  //     BGMessageListener was registered (async init); park.ts retries it
  //   'Promise timed out after 8000ms, using fallback' → the screenPromise
  //     budget was spent while the SW/IndexedDB was still initializing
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

    // Cold-start fix: the auto-restored park page must draw the screenshot at
    // viewport size (see the hard assert below). A text-only page means the SW
    // never answered within the screenPromise budget — a failure of the
    // timing budget, reported in the assertion message.
    const mAuto = await readParkPreviewMetrics(parkPage2!);
    const autoTextMode = !mAuto.hasScreen;
    const autoScale = parseScaleX(mAuto.transform);
    const autoFillRatio = mAuto.innerWidth > 0 && mAuto.naturalWidth > 0 ? (mAuto.naturalWidth * autoScale) / mAuto.innerWidth : 0;
    log(`  Auto-restored park page (cold start): transform="${mAuto.transform}" hasScreen=${mAuto.hasScreen} fill=${autoFillRatio.toFixed(3)}` +
      (autoTextMode ? ' [text-only]' : ''));
    // Cold-start fix: the restored page must render the SAME preview as a warm
    // load. A text-only page is a hard failure of the timing budget.
    runner.assert(
      !autoTextMode && autoFillRatio > 0.9 && autoFillRatio < 1.1,
      `restored park page after restart renders the screenshot at viewport size (hasScreen=${mAuto.hasScreen}, fill=${autoFillRatio.toFixed(3)})`,
    );

    // The user's scenario: OPEN the suspended tab after the browser has fully
    // started. Reload the park page so it re-requests its data with the DB and
    // tabInfos already loaded — this is where the lost zoomFactor shows up.
    log('  Reloading the restored park page (simulating the user opening the suspended tab)...');
    await parkPage2!.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(e => log(`  reload note: ${(e as Error).message}`));
    const drawnB2 = await waitForParkPageDrawn(parkPage2!);
    runner.assert(drawnB2, 'reloaded park page drew its content');

    const mB = await readParkPreviewMetrics(parkPage2!);
    const scaleB = parseScaleX(mB.transform);
    const displayedWidthB = mB.naturalWidth * scaleB;
    const fillRatioB = mB.innerWidth > 0 ? displayedWidthB / mB.innerWidth : 0;
    log(`  Restored park page metrics (after reload): transform="${mB.transform}" scale=${scaleB}`);
    log(`  natural=${mB.naturalWidth}x${mB.naturalHeight} inner=${mB.innerWidth}x${mB.innerHeight} dpr=${mB.devicePixelRatio}`);
    log(`  Displayed preview width = ${displayedWidthB}px vs viewport ${mB.innerWidth}px (fill ratio ${fillRatioB.toFixed(3)})`);

    // ─── Diagnostics: what state does the SW have after restart? ─────────────
    const parkQuery = new URL(parkPage2!.url());
    const urlTabId = parkQuery.searchParams.get('tabId');
    const urlSessionId = parkQuery.searchParams.get('sessionId');
    log(`  Park URL params: tabId=${urlTabId}, sessionId=${urlSessionId}`);

    const capB = await screenshotPixRat(browser2, Number(urlTabId), urlSessionId);
    log(`  Screenshot after restart: exists=${capB.exists}, pixRat=${capB.pixRat} (pixRat kept per issue #68)`);

    const tabInfoDiag = await evalInSW<string>(browser2, `(async () => {
      const infos = tabManager.getTabInfosCopy();
      const entry = infos['${urlTabId}'] ?? null;
      return JSON.stringify({
        entryExists: entry != null,
        zoomFactor: entry ? (entry._zoomFactor ?? null) : null,
        parked: entry ? (entry._parked ?? null) : null,
        restoredKeys: Object.keys(infos).length,
      });
    })()`);
    log(`  TabInfo after restart (tabId=${urlTabId}): ${tabInfoDiag}`);

    // ─── Issue #68 assertions ─────────────────────────────────────────────────
    // softAssert so all diagnostics print even when the bug reproduces.
    runner.softAssert(
      capB.exists,
      `screenshot still available after restart (pixRat=${capB.pixRat} kept — issue says pixRat is preserved)`,
    );

    // Expected correct behaviour: the preview still fills the viewport after the
    // restart (zoomFactor compensation preserved). Issue #68: fill ratio ≈ 1/zoom.
    runner.softAssert(
      fillRatioB > 0.9 && fillRatioB < 1.1,
      `ISSUE #68 REPRO CHECK — restored preview fills viewport (fill ratio ${fillRatioB.toFixed(3)}; bug = ~${(1 / ZOOM).toFixed(2)})`,
    );

    if (fillRatioB <= 0.9 || fillRatioB >= 1.1) {
      log(`  >>> ISSUE #68 REPRODUCED: preview is ${(fillRatioB * 100).toFixed(0)}% of viewport width (expected ~100%)`);
      log(`  >>> transform="${mB.transform}" — cssScale() = 1/pixRat without the lost zoomFactor compensation`);
    }
  } finally {
    if (parkConsoleLines.length > 0) {
      log(`  Park page console during cold start + reload (${parkConsoleLines.length} lines):`);
      for (const line of parkConsoleLines.slice(0, 40)) log(`    ${line}`);
    }
    if (getSWLogs) {
      const logs = await getSWLogs();
      const relevant = logs.filter(l =>
        l.includes('getScreen') || l.includes('tabInfos') || l.includes('zoom') || l.includes('Zoom'));
      if (relevant.length > 0) {
        log(`  Relevant SW logs after restart (${relevant.length}):`);
        for (const line of relevant) log(`    ${line}`);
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
