# Late-Path Tracing — the Screenshot Delivery "Black Box" (Issue #68)

**Status:** shipped in commit `6bfd9f2`. **OFF by default** (flags, see below); in production it writes to no console, no memory, no network.
**Related documents:** measurement summary — [PERFORMANCE_IMPROVEMENTS.md](PERFORMANCE_IMPROVEMENTS.md); investigation history — [plan-issue68-zoom-fix.md](plan-issue68-zoom-fix.md); probe — `test/puppeteer/probes/park-switch-latency-probe.ts`.

## Why it exists

Reports like "after a restart the preview takes a quarter of the window" or "the picture appears with up to a second of delay" cannot be reproduced from the description alone: they depend on a cold service worker, the restart moment and discarded tabs. Tracing is an in-memory ring buffer that records **both sides** of a single request (the BG prefetch in `TabManager` and the park page's own request) on **one absolute `Date.now()` timeline**. It is exactly what uncovered the double `drawContent` with a redundant JPEG decode (fix `2b7381b`) and proved IndexedDB is read exactly once.

## How to enable / disable

| Side | Flag (master switch) | Where to set it |
|---|---|---|
| Service worker | `globalThis.__tsTraceScreen = true` | `chrome://serviceworker-internals` → Inspect, or the probe (it does this itself, `TRACE_ON_EXPR`) |
| Park page | `window.__tsTracePark = true` | Only BEFORE its script starts: `page.evaluateOnNewDocument` (that is what the probe does) |

- The flag must be set **before** the traced requests. For the SW a simple eval in its context is enough (it wakes the worker and sets the flag); for the park page a flag typed manually into the opened console arrives too late — the page has already run. So the park side is enabled by the probe.
- The console echo (`[SCR:LATE] …` / `[PARK +Nms] …`) and the buffer are controlled by the **same** flag: everything is off or everything is on. There is no separate "quiet mode" anymore.
- By default both flags are unset → `ScreenshotController.trace()` and `tlog()` are no-ops and the buffers are never created.

## Where the data lives

| Side | Global | Limit | Constant |
|---|---|---|---|
| SW | `globalThis.__tsScreenTimeline` | 500 entries | `ScreenshotController.TRACE_BUFFER_MAX` |
| Park page | `window.__tsParkTimeline` | 400 entries | `PARK_TIMELINE_MAX` in `park.ts` |

Ring buffer: on overflow `shift()` drops the oldest entry, so the footprint is constant (~50–100 KB per side). With the flag off the buffers do not exist at all.

## Record format

- SW: `{ mark, at, req, key: 'sessionId:tabId', ...extra }` — `req` tells the BG prefetch apart from the page's request; `at` is an absolute `Date.now()`.
- Park page: `{ mark, at, rel, ...extra }` — `rel` = `at − t0Page` (page age in ms).

### Main SW marks
`prefetch:start/done/skip-*` (TabManager) · `getScreen:enter / settings / db-not-init-wait / db-init-* / cache-pending->own-db-read / cache-ready / cache-mismatch->cleared / dbRead-start/dbRead-done / answered-from-cache|db|null` · `early:getScreen-request / early:dataForParkPage-* / early:listener-removed` (background.ts) · `real:getScreen-request` (BGMessageListener).

### Main park-page marks
`page:script-start` · `send:/recv:getScreen`, `send:/recv:parkData`, `resp:*/timeout:*` (round trip with its budget) · `continueCheck:start` · `firstPaint:screen-answer / firstPaint:done` · `applyScreenState:*` · `refresh:start` · `applyLateParkData:*` · `drawContent:start / assign-src / same-src-skip / text-mode / done` · `img:onload/onerror` · `startEX`.

## How to read it (a typical investigation)

1. Enable both flags (the probe does it itself), reproduce the scenario.
2. Merge the two timelines by absolute `at` into one table — the `park-switch-latency-probe.ts` probe does that and flags duplicate IndexedDB reads (`DUPLICATE READ`).
3. Split the delay into buckets: `settings` → `dbRead` → dataURL transfer (`resp:getScreen` in the park page) → `img:onload` (decode) → first visible frame. Whatever is left is renderer start/compositing in Chrome (outside our code).

## Roadmap (monetization)

The mechanism is designed as the basis for a future Pro feature "export a problem report": the user exports both timelines into a ticket with one action. Buffer limits are raised by editing a single constant (`TRACE_BUFFER_MAX` / `PARK_TIMELINE_MAX`).

## Change history

- `6bfd9f2` — tracing introduced (buffer always on, console behind the flag).
- Current state — **fully flag-gated, OFF by default**: the buffer and the console echo are enabled together by the `__tsTraceScreen` / `__tsTracePark` flags.
