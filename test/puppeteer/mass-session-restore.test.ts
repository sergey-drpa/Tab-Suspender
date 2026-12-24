/**
 * Tab Suspender — Mass Session Restore E2E Test
 *
 * A browser restart with hundreds of suspended tabs must not load every
 * park.html at once: all park pages share ONE extension process with the
 * service worker, so loading them together exhausts it and Chrome reports
 * "Tab Suspender has crashed".
 *
 * This test talks CDP over a pipe instead of using Puppeteer: Puppeteer attaches
 * to every tab, and attaching a debugger to a discarded tab loads it again.
 * The extension is installed right after each launch, so on the restart it meets
 * the already restored tabs.
 *
 * Run:
 *   cd test/puppeteer && npx tsx mass-session-restore.test.ts
 *
 * Env:
 *   TABS            number of suspended tabs (default 150)
 *   WATCH_SEC       seconds to observe after the restart (default 60)
 *   MAX_LOADED      allowed number of park pages loading at once (default 25)
 *   EXTENSION_PATH  built extension to test (default ../../build_dir)
 *   SNAPSHOT        folder with a prepared profile: created when missing, reused otherwise.
 *                   Keep EXTENSION_PATH the same, the extension ID depends on it.
 *   PUPPETEER_EXECUTABLE_PATH  browser to use (default: Puppeteer's Chrome)
 */

import path from 'path';
import fs from 'fs';
import { execSync, spawn, type ChildProcess } from 'child_process';
import type { Readable, Writable } from 'stream';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer';
import { EXTENSION_PATH as BUILD_DIR, sleep, log } from './base/BrowserHelper.js';
import { createTestRunner } from './base/AssertHelper.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SESSION_DIR = path.join(__dirname, 'test-session', '.test-session-mass-restore');
const EXTENSION_PATH = process.env.EXTENSION_PATH ?? BUILD_DIR;
const SNAPSHOT = process.env.SNAPSHOT;
const TABS = parseInt(process.env.TABS ?? '150');
const WATCH_SEC = parseInt(process.env.WATCH_SEC ?? '60');
const MAX_LOADED = parseInt(process.env.MAX_LOADED ?? '25');

/** Minimal CDP client which attaches to the extension service worker only. */
class PipeBrowser {
  private seq = 0;
  private buffer = '';
  private readonly waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private swSession: string | null = null;
  private extensionId = '';

  private constructor(private readonly proc: ChildProcess) {
    (proc.stdio[4] as Readable).setEncoding('utf8').on('data', (chunk: string) => {
      const parts = (this.buffer + chunk).split('\0');
      this.buffer = parts.pop()!;
      for (const part of parts) this.onMessage(JSON.parse(part));
    });
  }

  static async launch(args: string[]): Promise<PipeBrowser> {
    const executable = process.env.PUPPETEER_EXECUTABLE_PATH ?? puppeteer.executablePath();
    const browser = new PipeBrowser(spawn(executable, [
      '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', `--user-data-dir=${SESSION_DIR}`,
      '--no-first-run', '--no-default-browser-check', '--disable-sync', '--no-sandbox', '--window-size=1400,900', ...args,
    ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] }));
    browser.extensionId = (await browser.send('Extensions.loadUnpacked', { path: EXTENSION_PATH })).id;
    return browser;
  }

  private onMessage(m: any): void {
    if (m.method === 'Target.detachedFromTarget' && m.params.sessionId === this.swSession) this.swSession = null;
    const w = this.waiting.get(m.id);
    if (!w) return;
    this.waiting.delete(m.id);
    if (m.error) w.reject(new Error(m.error.message)); else w.resolve(m.result);
  }

  send(method: string, params: object = {}, sessionId?: string, timeoutMs = 120000): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error(`${method} timed out`)); }, timeoutMs);
      this.waiting.set(id, {
        resolve: v => { clearTimeout(timer); resolve(v); },
        reject: e => { clearTimeout(timer); reject(e); },
      });
      (this.proc.stdio[3] as Writable).write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }

  async evalInSW<T>(expression: string, timeoutMs?: number): Promise<T> {
    if (!this.swSession) {
      const { targetInfos } = await this.send('Target.getTargets', {}, undefined, timeoutMs);
      const sw = targetInfos.find((t: any) => t.type === 'service_worker' && t.url.includes(this.extensionId));
      if (!sw) throw new Error('service worker is not running');
      this.swSession = (await this.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true }, undefined, timeoutMs)).sessionId;
    }
    const { result, exceptionDetails } = await this.send('Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true }, this.swSession!, timeoutMs);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }

  async waitForInit(): Promise<void> {
    for (let i = 0; i < 120; i++) {
      if (await this.evalInSW<boolean>(`typeof tabManager === 'object' && database?.isInitialized() === true`, 3000).catch(() => false)) return;
      await sleep(500);
    }
    throw new Error('extension did not start');
  }

  async close(): Promise<void> {
    const exited = new Promise<void>(r => this.proc.once('exit', () => r()));
    await this.send('Browser.close', {}, undefined, 5000).catch(() => {});
    await Promise.race([exited, sleep(20000)]);
    this.proc.kill('SIGKILL');
  }
}

/** Memory of the largest renderer started for this profile, in MB. */
function biggestRendererMb(): number {
  try {
    return Math.round(Math.max(0, ...execSync('ps -axww -o rss=,command=', { maxBuffer: 1 << 26 }).toString().split('\n')
      .filter(l => l.includes('--type=renderer') && l.includes(SESSION_DIR))
      .map(l => parseInt(l.trim()))) / 1024);
  } catch { return 0; }
}

interface Sample { total: number; loading: number; withIcon: number; discarded: number }

const SAMPLE_JS = `chrome.tabs.query({}).then(ts => {
  const p = ts.filter(t => t.url && t.url.startsWith(parkUrl));
  return { total: p.length, loading: p.filter(t => t.status === 'loading').length,
           withIcon: p.filter(t => t.favIconUrl).length, discarded: p.filter(t => t.discarded).length };
})`;

async function prepareProfile(): Promise<void> {
  fs.rmSync(SESSION_DIR, { recursive: true, force: true });
  const browser = await PipeBrowser.launch([]);
  try {
    await browser.waitForInit();
    // Build the park tabs directly, each with its own retina-size JPEG like a real screenshot has.
    const size = await browser.evalInSW<number>(`(async () => {
      const c = new OffscreenCanvas(2880, 1800), g = c.getContext('2d');
      for (let i = 0; i < 1500; i++) { g.fillStyle = 'hsl(' + (i * 47 % 360) + ',60%,60%)'; g.fillRect(i * 97 % 2880, i * 61 % 1800, 45, 14); }
      const b = new Uint8Array(await (await c.convertToBlob({ type: 'image/jpeg', quality: 0.7 })).arrayBuffer());
      let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192));
      globalThis.__shot = 'data:image/jpeg;base64,' + btoa(s);
      return __shot.length;
    })()`);
    log(`  screenshot size: ${Math.round(size / 1024)} KB`);
    for (let i = 0; i < TABS; i += 10) {
      // Discard a tab only after it finished loading, otherwise its park.html URL is lost.
      await browser.evalInSW(`(async () => {
        const ids = [];
        for (let i = ${i}; i < ${Math.min(i + 10, TABS)}; i++) {
          const id = 900000 + i;
          await ScreenshotController.addScreen(id, __shot, 2);
          ids.push((await chrome.tabs.create({ active: false, url: parkUrl + '?tabId=' + id + '&title=Tab%20' + i
            + '&url=' + encodeURIComponent('https://example.com/?n=' + i) + '&sessionId=' + (TSSessionId - 60000) })).id);
        }
        for (const id of ids) {
          for (let n = 0; n < 100; n++) {
            const t = await chrome.tabs.get(id).catch(() => null);
            if (!t || t.status === 'complete') break;
            await new Promise(r => setTimeout(r, 100));
          }
          await chrome.tabs.discard(id).catch(() => {});
        }
      })()`);
      if (i % 100 === 0) log(`  prepared ${i + 10}: ${JSON.stringify(await browser.evalInSW<Sample>(SAMPLE_JS))} renderer=${biggestRendererMb()}MB`);
    }
    await sleep(3000);
  } finally {
    await browser.close();
  }
  await sleep(1000);
}

async function main(): Promise<void> {
  const runner = createTestRunner();

  runner.section(`Prepare ${TABS} suspended tabs`);
  if (SNAPSHOT && fs.existsSync(SNAPSHOT)) {
    fs.rmSync(SESSION_DIR, { recursive: true, force: true });
    fs.cpSync(SNAPSHOT, SESSION_DIR, { recursive: true });
  } else {
    await prepareProfile();
    if (SNAPSHOT) fs.cpSync(SESSION_DIR, SNAPSHOT, { recursive: true });
  }
  // Chrome would otherwise run the service worker script cached by the previous build.
  fs.rmSync(path.join(SESSION_DIR, 'Default', 'Service Worker'), { recursive: true, force: true });

  runner.section('Restart the browser with session restore');
  const browser = await PipeBrowser.launch(['--restore-last-session', '--hide-crash-restore-bubble']);
  let peakLoading = 0, peakMb = 0, silence = 0, longestSilence = 0, reloads = 0;
  let last: Sample | null = null;
  const started = Date.now();
  try {
    await browser.waitForInit();
    // Count the reloads the extension asks for
    await browser.evalInSW(`(() => { globalThis.__reloads = 0; const o = chrome.tabs.reload.bind(chrome.tabs);
      chrome.tabs.reload = (...a) => { __reloads++; return o(...a); }; })()`);
    while (Date.now() - started < WATCH_SEC * 1000) {
      const s = await browser.evalInSW<Sample>(SAMPLE_JS, 4000).catch(() => null);
      const mb = biggestRendererMb();
      peakMb = Math.max(peakMb, mb);
      if (s) {
        last = s; silence = 0;
        peakLoading = Math.max(peakLoading, s.loading);
        reloads = await browser.evalInSW<number>('__reloads', 4000).catch(() => reloads);
      } else longestSilence = Math.max(longestSilence, ++silence);
      log(`  t=${((Date.now() - started) / 1000).toFixed(0)}s ${s ? JSON.stringify(s) : 'service worker did not answer'} reloads=${reloads} renderer=${mb}MB`);
      await sleep(1500);
    }
    log(`  RESULT tabs=${TABS} peakLoading=${peakLoading} reloads=${reloads} peakRenderer=${peakMb}MB longestSilence=${longestSilence} last=${JSON.stringify(last)}`);
    runner.softAssert(longestSilence < 2, `service worker kept answering (longest silence: ${longestSilence} samples)`);
    runner.softAssert(last?.total === TABS, `all ${TABS} suspended tabs survived (got ${last?.total})`);
    runner.softAssert(peakLoading <= MAX_LOADED, `at most ${MAX_LOADED} park pages loading at once (peak ${peakLoading})`);
  } finally {
    await browser.close();
    fs.rmSync(SESSION_DIR, { recursive: true, force: true });
  }
  runner.summarize();
  if (runner.hasFailed()) process.exitCode = 1;
}

main().catch(e => { console.error(e); process.exit(1); });
