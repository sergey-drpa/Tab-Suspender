/**
 * Manual probe (NOT part of the CI test pipeline — lives in probes/, not in the
 * shard list of .github/workflows/CI.yml).
 *
 * Measures the park page's "switch → picture" latency and — the reason this
 * probe exists — merges the SERVICE WORKER timeline (ScreenshotController.trace)
 * with the PARK PAGE timeline (window.__tsParkTimeline) into one list stamped
 * against the activation moment. That is what explains a late picture:
 * renderer start, IndexedDB reads (and whether the BG prefetch caused a
 * DUPLICATE read), message round-trips, first paint, src assignment, image load.
 *
 * Scenario: the tab is suspended while HIDDEN, stays parked for N seconds, then
 * the user activates it. With DISCARD=1 the parked tab is discarded (renderer
 * unloaded) so activation reloads park.html from scratch in front of the user —
 * the case where the latency is actually felt.
 *
 * Run:  npx tsx probes/park-switch-latency-probe.ts
 *       DISCARD=1 SESSION_DIR=/tmp/perf-new npx tsx probes/park-switch-latency-probe.ts
 */
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import type { Page } from 'puppeteer';
import { launchBrowser, sleep, log } from '../base/BrowserHelper.js';
import {
  getExtensionId, evalInSW, suspendTabById, queryChromeTabs,
  waitForParkPages, getParkPages, getSetting, setSetting, waitForExtensionInit,
  installSWLogCapture,
} from '../base/ExtensionHelper.js';

const __dirname   = path.dirname(fileURLToPath(import.meta.url));
const SESSION_DIR = process.env.SESSION_DIR || path.join(__dirname, '..', 'test-session', '.probe-latency');
const HIDDEN_WAIT_MS = Number(process.env.HIDDEN_WAIT_MS || 30000);
const DISCARD = process.env.DISCARD === '1';
// LARGE_SHOT=1 paints random noise over the page: its park screenshot is then
// megabytes instead of a ~200 KB mostly-white JPEG, reproducing a real user's
// profile (heavy page) where the IndexedDB read and the JPEG decode take longer.
const LARGE_SHOT = process.env.LARGE_SHOT === '1';
// COLD_SW=1 keeps the service worker ASLEEP until the park page's own message
// wakes it: the tab is activated through the browser-level CDP command and
// frames are taken from the park page target, because any evalInSW before
// activation would start the SW and erase its start-up cost from the numbers.
const COLD_SW = process.env.COLD_SW === '1';
// BIG_RECORD=1 overwrites the parked tab's screenshot with a valid multi-megabyte
// JPEG generated in the SW (OffscreenCanvas) — a reliable heavy-payload scenario.
const BIG_RECORD = process.env.BIG_RECORD === '1';

// SW-side tracing switch: ScreenshotController.trace() records into
// globalThis.__tsScreenTimeline and prints [SCR:LATE] lines only while it is on.
const TRACE_ON_EXPR = 'globalThis.__tsTraceScreen = true; '
  + 'globalThis.__tsScreenTimeline = globalThis.__tsScreenTimeline || []; true';

/**
 * A merged mark: `src` tells which side produced it, `at` is absolute Date.now()
 * so SW and page stamps share one axis, `rel` is relative to the page's own
 * script start (kept for debugging).
 */
interface Mark { src: string; mark: string; at: number; extra: Record<string, unknown> }

const strip = (o: any, keys: string[]): Record<string, unknown> => {
  const result: Record<string, unknown> = {};
  for (const k of Object.keys(o ?? {})) if (!keys.includes(k)) result[k] = o[k];
  return result;
};

/**
 * Browser-level `Target` helpers. They run through a page target's CDP session
 * and never touch the extension, so a cold service worker stays asleep.
 */
async function getTargetInfos(via: any): Promise<any[]> {
  const session = await via.target().createCDPSession();
  try {
    const { targetInfos } = await session.send('Target.getTargets');
    return targetInfos as any[];
  } finally {
    await session.detach().catch(() => {});
  }
}

async function activateTargetCdp(via: any, targetId: string): Promise<void> {
  const session = await via.target().createCDPSession();
  try {
    await session.send('Target.activateTarget', { targetId });
  } finally {
    await session.detach().catch(() => {});
  }
}

const parkConsole: string[] = [];
const attach = async (target: import('puppeteer').Target) => {
  if (target.type() !== 'page') return;
  try {
    const session = await target.createCDPSession();
    await session.send('Runtime.enable').catch(() => {});
    // The park page's [PARK …] console echo is opt-in (window.__tsTracePark):
    // production stays silent. Inject the flag for future navigations (the
    // discard reload) AND evaluate it for the document that may already be
    // loading, so either timing still shows the marks. The timeline itself is
    // read from window.__tsParkTimeline and needs no flag.
    await session.send('Page.enable').catch(() => {});
    await session.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'window.__tsTracePark = true;',
    }).catch(() => {});
    await session.send('Runtime.evaluate', {
      expression: 'window.__tsTracePark = true;',
    }).catch(() => {});
    session.on('Runtime.consoleAPICalled', (ev: any) => {
      const text = (ev.args || []).map((a: any) => a.value != null ? String(a.value) : (a.description ?? '')).join(' ');
      if (/\[PARK|Draw Image|Image finally|Complete!!!|Get Screen|Continue Check|parkData unavailable|timed out/.test(text))
        parkConsole.push(`[+${Date.now() - T0}ms] ${text}`);
    });
  } catch { /* gone */ }
};
let T0 = Date.now();

async function main() {
  if (fs.existsSync(SESSION_DIR)) fs.rmSync(SESSION_DIR, { recursive: true });
  fs.mkdirSync(SESSION_DIR, { recursive: true });

  const browser = await launchBrowser(SESSION_DIR);
  const extId = await getExtensionId(browser);
  await waitForExtensionInit(browser);
  // Start collecting SW console before anything happens: [SCR:LATE] lines are
  // the human-readable half of the timeline dumped below.
  const drainSWLogs = await installSWLogCapture(browser) as unknown as () => Promise<string[]>;
  T0 = Date.now();

  const tabs0 = await queryChromeTabs(browser);
  for (const et of tabs0.filter(t => t.url?.startsWith(`chrome-extension://${extId}`)))
    await evalInSW(browser, `chrome.tabs.remove(${et.id})`).catch(() => {});
  await sleep(300);

  const orig = await getSetting(browser, 'screenshotsEnabled');
  await setSetting(browser, 'screenshotsEnabled', true);

  const blank = await browser.newPage();
  await blank.goto('about:blank');

  const page = await browser.newPage();
  await page.goto('https://example.com/', { waitUntil: 'load', timeout: 20000 }).catch(() => {});
  await sleep(500);
  if (LARGE_SHOT) {
    // Random noise defeats JPEG compression: the screenshot becomes a
    // multi-megabyte record instead of a nearly-blank one.
    await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = window.innerWidth;
      canvas.height = window.innerHeight;
      const ctx = canvas.getContext('2d');
      if (ctx == null) return;
      const image = ctx.createImageData(canvas.width, canvas.height);
      for (let i = 0; i < image.data.length; i += 4) {
        image.data[i] = Math.random() * 256;
        image.data[i + 1] = Math.random() * 256;
        image.data[i + 2] = Math.random() * 256;
        image.data[i + 3] = 255;
      }
      ctx.putImageData(image, 0, 0);
      canvas.style.cssText = 'position:fixed;inset:0;z-index:2147483647';
      document.body.appendChild(canvas);
    }).catch(() => null);
    log('LARGE_SHOT: noise page painted');
  }
  await page.bringToFront(); // visible → captureVisibleTab works
  await sleep(4000);

  const tabs = await queryChromeTabs(browser);
  const target = tabs.find(t => t.url?.includes('example.com'));
  if (target == null) throw new Error('target tab not found');

  // Hide the tab again, then suspend it → park page loads while HIDDEN
  await blank.bringToFront();
  await sleep(500);
  await suspendTabById(browser, target.id);
  await waitForParkPages(browser, extId, 1, 15000);
  const park = (await getParkPages(browser, extId))[0];
  for (const t of browser.targets()) await attach(t);
  browser.on('targetcreated', (t) => { void attach(t); });
  log(`park page loaded hidden at +${Date.now() - T0}ms — waiting ${HIDDEN_WAIT_MS}ms...`);
  await sleep(HIDDEN_WAIT_MS);

  if (DISCARD) {
    const discarded = await evalInSW<boolean>(browser, `new Promise(res => chrome.tabs.discard(${target.id}, () => res(true)))`).catch(() => false);
    log(`discarded parked tab ${target.id}: ${discarded}`);
    await sleep(2000); // let the renderer actually unload
  }

  if (BIG_RECORD) {
    // Overwrite the parked tab's screenshot with a valid multi-megabyte JPEG so
    // the payload cost matches a heavy user profile. Unlike LARGE_SHOT this does
    // not depend on html2canvas picking up the injected canvas: the record is
    // written straight into TSDB from the SW (OffscreenCanvas works there).
    const r = await evalInSW<string>(browser, `(async () => {
      const canvas = new OffscreenCanvas(2400, 1916);
      const ctx = canvas.getContext('2d');
      const image = ctx.createImageData(2400, 1916);
      for (let i = 0; i < image.data.length; i += 4) {
        image.data[i] = Math.random() * 256;
        image.data[i + 1] = Math.random() * 256;
        image.data[i + 2] = Math.random() * 256;
        image.data[i + 3] = 255;
      }
      ctx.putImageData(image, 0, 0);
      const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
      const buf = await blob.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000)
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      const dataUrl = 'data:image/jpeg;base64,' + btoa(binary);
      const screen = dataUrl;
      const db = await new Promise((res, rej) => { const rr = indexedDB.open('TSDB', 6); rr.onsuccess = () => res(rr.result); rr.onerror = () => rej(rr.error); });
      await new Promise((res, rej) => {
        const tx = db.transaction(['screens'], 'readwrite');
        tx.objectStore('screens').put({ id: ${target.id}, sessionId: TSSessionId, added_on: new Date(), screen: screen, pixRat: 2, zoomFactor: 1 });
        tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
      });
      db.close();
      return JSON.stringify({ bytes: screen.length });
    })()`);
    log(`BIG_RECORD: injected ${JSON.parse(r).bytes} bytes (base64 dataURL) for tab ${target.id}`);
    await sleep(500);
  }

  // THE MEASUREMENT: activation → frames of the surface the user sees.
  //  - default: chrome.tabs.captureVisibleTab from the SW (the extension's own
  //    API); Chrome rate-limits it to ~2 calls/s, so frames are ~500ms apart.
  //  - COLD_SW: the park page's own CDP screenshot, because this mode exists to
  //    keep the service worker ASLEEP until the page's message wakes it.
  if (COLD_SW) {
    if (!DISCARD)
      log('COLD_SW without DISCARD=1: the renderer stays warm, only the SW cost is measured');
    // Console tracing can only be switched on once the SW exists. Its timeline
    // ring buffer is kept unconditionally, so the marks are recorded anyway.
    browser.on('targetcreated', (t) => {
      if (t.type() !== 'service_worker') return;
      void t.createCDPSession()
        .then((session) => session.send('Runtime.evaluate', { expression: TRACE_ON_EXPR }))
        .catch(() => { /* execution context not ready — buffer still records */ });
    });
  } else {
    await evalInSW(browser, TRACE_ON_EXPR).catch(() => null);
  }

  const tActivate = Date.now();
  const deadline = tActivate + 4000;
  const frames: Array<{ t: number; bytes: number; file?: string }> = [];
  let parkLive: Page | null = null;

  if (COLD_SW) {
    // Same effect as a user click on the tab, with no extension API in between.
    const targetInfos = await getTargetInfos(blank);
    const parkTarget = targetInfos.find(ti =>
      String(ti.url).includes('park.html') && String(ti.url).includes(`tabId=${target.id}`));
    if (parkTarget == null)
      throw new Error('park page target not found for CDP activation');
    await activateTargetCdp(blank, parkTarget.targetId);
    log(`activated via CDP Target.activateTarget (${parkTarget.targetId})`);
  } else if (DISCARD) {
    await evalInSW(browser, `chrome.tabs.update(${target.id}, { active: true })`);
  } else {
    await park.bringToFront();
  }

  const captureLoop = (async () => {
    let n = 0;
    while (Date.now() < deadline) {
      if (COLD_SW) {
        if (parkLive == null) {
          const pages = await browser.pages();
          parkLive = pages.find(p => p.url().startsWith(`chrome-extension://${extId}`) && p.url().includes('park.html')) ?? null;
        }
        if (parkLive != null) {
          try {
            const shot = await parkLive.screenshot({ type: 'jpeg', quality: 40, fromSurface: true }) as Buffer;
            const t = Date.now() - tActivate;
            const file = path.join(SESSION_DIR, `frame-${n++}-${t}ms.jpg`);
            fs.writeFileSync(file, shot);
            frames.push({ t, bytes: shot.length, file });
          } catch { /* target still navigating/unloaded — retry */ }
        }
        await sleep(40);
        continue;
      }
      const dataUrl = await evalInSW<string>(browser, `new Promise(res => chrome.tabs.captureVisibleTab(null, { format: 'jpeg', quality: 40 }, u => res(u)))`).catch(() => null);
      if (dataUrl != null && dataUrl.startsWith('data:image')) {
        const bytes = Buffer.from(dataUrl.split(',')[1], 'base64');
        const file = path.join(SESSION_DIR, `frame-${n++}-${Date.now() - tActivate}ms.jpg`);
        fs.writeFileSync(file, bytes);
        frames.push({ t: Date.now() - tActivate, bytes: bytes.length, file });
      }
      await sleep(500); // Chrome rate-limits captureVisibleTab to 2 calls/s
    }
  })();

  // Secondary: DOM/decode readiness (needs a live JS context, starts later by
  // nature — the captured frames above are the primary signal).
  let latency = -1;
  while (Date.now() < deadline) {
    if (parkLive == null) {
      const pages = await browser.pages();
      parkLive = pages.find(p => p.url().startsWith(`chrome-extension://${extId}`) && p.url().includes('park.html')) ?? null;
      if (parkLive == null) { await sleep(40); continue; }
    }
    const st = await parkLive.evaluate(async () => {
      const el = document.getElementById('screen') as HTMLImageElement | null;
      if (el == null) return { has: false };
      const laidOut = el.offsetWidth > 0 && !document.body.classList.contains('no-screenshot');
      // img.decode() resolves only when the bitmap is DECODED and raster-ready —
      // img.complete can be true long before the pixels are paintable.
      const decoded = el.complete && el.naturalWidth > 0
        ? await el.decode().then(() => true).catch(() => false)
        : false;
      return { has: laidOut && decoded };
    }).catch(() => null);
    if (st?.has) { latency = Date.now() - tActivate; break; }
    await sleep(40);
  }
  await captureLoop;

  // Paint moment = the largest size jump between consecutive captured frames.
  let paintAt = -1;
  let maxBytes = 0;
  for (const f of frames) maxBytes = Math.max(maxBytes, f.bytes);
  for (let i = 1; i < frames.length; i++) {
    const jump = frames[i].bytes - frames[i - 1].bytes;
    if (jump > maxBytes * 0.25 && (paintAt < 0 || frames[i].bytes > frames[paintAt].bytes))
      paintAt = i;
  }
  log(`\n>>> SWITCH→PICTURE (DOM+decode ready): ${latency}ms`);
  log(`>>> SWITCH→PICTURE (VISUAL paint):     ${paintAt >= 0 ? frames[paintAt].t + 'ms (frame jump ' + (frames[paintAt].bytes - frames[paintAt - 1].bytes) + ' bytes)' : 'no jump detected'}`);
  log(`>>> visible-tab frames (ms→bytes, saved in ${SESSION_DIR}): ` +
    frames.map(f => `${f.t}→${f.bytes}`).join(', '));

  // ── Late-path breakdown ────────────────────────────────────────────────────
  const swRaw = await evalInSW<string>(browser, 'JSON.stringify(globalThis.__tsScreenTimeline || [])').catch(() => '[]');
  let swTimeline: any[] = [];
  try { swTimeline = JSON.parse(swRaw); } catch { swTimeline = []; }
  const parkTimeline: any[] = parkLive != null
    ? await parkLive.evaluate(() => (window as any).__tsParkTimeline ?? []).catch(() => [] as any[])
    : [];

  const marks: Mark[] = [
    ...swTimeline.map((m: any) => ({ src: 'SW', mark: String(m.mark), at: Number(m.at), extra: strip(m, ['mark', 'at']) })),
    ...parkTimeline.map((m: any) => ({ src: 'PARK', mark: String(m.mark), at: Number(m.at), extra: strip(m, ['mark', 'at']) })),
  ].filter(m => Number.isFinite(m.at))
    // The SW ring buffer may still hold marks from the suspension phase (tens of
    // seconds earlier); page marks are kept as-is.
    .filter(m => m.src !== 'SW' || m.at >= tActivate - 5000);
  marks.sort((a, b) => a.at - b.at);

  log('\n--- merged late-path timeline (ms relative to ACTIVATION) ---');
  for (const m of marks) {
    const extra = Object.keys(m.extra).length > 0 ? ' ' + JSON.stringify(m.extra) : '';
    log(`  ${String(m.at - tActivate).padStart(6)}ms  [${m.src}] ${m.mark}${extra}`);
  }

  const scriptStart = marks.find(m => m.src === 'PARK' && m.mark === 'page:script-start');
  log(`\n>>> park renderer start (Chrome-side reload cost): ${scriptStart ? '+' + (scriptStart.at - tActivate) + 'ms' : 'not seen'}`);

  // Cold-SW detector: the park page carries the session id of the session that
  // PARKED it (it was loaded while hidden, before the wait). If the SW's current
  // TSSessionId differs, the service worker started fresh during this activation
  // — exactly the cold path this probe exists to measure.
  const parkedSid = String(parkTimeline.find((m: any) => m.mark === 'send:getScreen')?.sid ?? '');
  const swSid = await evalInSW<string>(browser, 'String(TSSessionId)').catch(() => '');
  log(`>>> session id at park time: ${parkedSid || 'n/a'}; SW session id now: ${swSid || 'n/a'} → ` +
    `${parkedSid && swSid ? (parkedSid === swSid ? 'SW stayed alive (warm)' : 'SW RESTARTED at activation (cold)') : 'undetermined'}`);

  const pageRequests = marks.filter(m => m.mark === 'early:getScreen-request' || m.mark === 'real:getScreen-request').length;
  const prefetches = marks.filter(m => m.mark === 'prefetch:start').length;
  log(`>>> park page [TS:getScreen] requests: ${pageRequests}; BG prefetch starts: ${prefetches}`);

  const readCounts = new Map<string, number[]>();
  for (const m of marks) {
    if (m.mark !== 'getScreen:dbRead-start') continue;
    const key = String(m.extra.key);
    const list = readCounts.get(key) ?? [];
    list.push(Number(m.extra.req));
    readCounts.set(key, list);
  }
  for (const [key, reqs] of readCounts)
    log(`>>> IndexedDB screenshot reads for ${key}: ${reqs.length} (req ${reqs.join(', ')})` +
      `${reqs.length > 1 ? '   <-- DUPLICATE READ' : ''}`);

  const prefetchDone = marks.filter(m => m.mark === 'prefetch:done');
  for (const m of prefetchDone)
    log(`>>> prefetch finished +${m.at - tActivate}ms, ${JSON.stringify(m.extra)}`);

  const swLines = (await drainSWLogs().catch(() => [] as string[])).filter(l => l.includes('[SCR:LATE]'));
  log(`\n--- SW [SCR:LATE] console lines: ${swLines.length} ---`);
  for (const l of swLines.slice(-80)) log('  ' + l);

  log('\n--- park page console (relative to session start) ---');
  for (const l of parkConsole.slice(-60)) log('  ' + l);

  await sleep(3000); // keep the window open so the result can be verified by eye

  if (orig != null) await setSetting(browser, 'screenshotsEnabled', orig).catch(() => {});
  await browser.close();
  process.exit(latency >= 0 || paintAt >= 0 ? 0 : 1);
}

main().catch(e => { console.error('FATAL', e); process.exit(1); });
